/**
 * Heuristics that inspect a model's text reply for claims it has not backed with tool calls:
 * "I created the file" with no write, "I will now ..." with no call, an unexecuted code fence,
 * a reflection-schema JSON leaking into the answer. Pure string functions, moved out of agent.ts.
 */

/**
 * Detects the "showed the code instead of writing it" failure mode: the model emits a
 * substantial markdown code fence (```html/js/... a file's worth of content) but never
 * emits a `[TOOL:...]` marker at all, so nothing gets written — the fence just renders
 * as inert text. This is distinct from the malformed/unparsed-marker guardrail above,
 * which only fires when a `[TOOL:` marker IS present but broken; here there is no marker
 * to begin with, so extractAllToolCalls silently returns zero calls with nothing to flag.
 * Weaker/local models fall back to this plain-markdown habit under load even when the
 * system prompt explicitly requires the heredoc block form (see large-file-writing skill).
 */
export function detectUnexecutedCodeFence(response: string): { language: string; lineCount: number } | null {
  if (response.includes("[TOOL:")) return null; // handled by the marker-based guardrail instead

  const fileLikeLangs = new Set([
    "html", "htm", "xml", "css", "scss", "js", "jsx", "ts", "tsx", "json", "yaml", "yml",
    "py", "python", "java", "c", "cpp", "cs", "php", "go", "rs", "rust", "sql", "sh", "bash", "ps1",
  ]);
  const fenceRe = /```([A-Za-z0-9_+-]*)\r?\n([\s\S]*?)```/g;
  let best: { language: string; lineCount: number } | null = null;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(response)) !== null) {
    const language = (match[1] || "").toLowerCase();
    const body = match[2] ?? "";
    const lineCount = body.split("\n").filter((l) => l.trim().length > 0).length;
    // Require either a recognized file-ish language, or enough lines that it reads as a
    // real file rather than a short illustrative snippet in a normal explanation.
    if (lineCount >= 8 && (fileLikeLangs.has(language) || lineCount >= 20)) {
      if (!best || lineCount > best.lineCount) best = { language: language || "text", lineCount };
    }
  }
  return best;
}

/**
 * Detects the "narrated a fake success" failure mode: the model writes prose CLAIMING a
 * tool ran and the work is done/submitted, but emits no `[TOOL:...]` marker and no native
 * tool_call, so nothing actually happened. Distinct from detectUnexecutedCodeFence (which
 * needs a code fence) - this fires on pure prose, e.g. weak local models that fall back to
 * the text protocol sometimes invent a plausible-sounding tool name (borrowed from the tool
 * list in the system prompt, e.g. "the gateway tool") and narrate a completed action instead
 * of emitting the marker. Only ever checked when toolResultsMap.size === 0 for this
 * iteration, so it can never misfire on a genuine summary written after a real tool result.
 */
export function detectFalseCompletionClaim(response: string): boolean {
  if (response.includes("[TOOL:")) return false; // a real marker is present, handled elsewhere

  const patterns = [
    // "the X tool was executed/ran/invoked" / "das X-Tool wurde ausgeführt"
    /\b(tool)\b[\s\S]{0,60}\b(was|were|has been|have been)\s+(executed|run|called|invoked)\b/i,
    /\btool[\s\S]{0,40}\bwurde\s+(erfolgreich\s+)?(ausgeführt|aufgerufen)\b/i,
    // "submitted/delivered as the final solution" / "als finale Lösung übermittelt"
    /\b(submitted|delivered)\b[\s\S]{0,40}\bas\s+(the\s+)?final\s+(solution|answer|result)\b/i,
    /\b(übermittelt|eingereicht|abgegeben)\b[\s\S]{0,40}\bals\s+(die\s+)?(finale|endgültige)\s+(lösung|antwort)\b/i,
    // "all files were submitted/written/created" / "alle Dateien wurden übermittelt/erstellt"
    /\b(files?)\b[\s\S]{0,40}\b(were|was)\s+(submitted|written|created|saved)\b/i,
    /\b(dateien?)\b[\s\S]{0,40}\b(wurden?|wurde)\s+(übermittelt|geschrieben|erstellt|gespeichert)\b/i,
  ];
  return patterns.some((re) => re.test(response));
}

/**
 * Detects a PAST-tense "the file was created/written/saved" claim in the model's own text -
 * e.g. "Der Taschenrechner wurde in /shared-workspace/calculator/index.html erstellt" after a
 * turn whose only filesystem call was a `read`. Unlike detectFalseCompletionClaim, this does
 * NOT require the absence of a [TOOL:] marker: the whole point is to catch a turn where a tool
 * DID run, just not one that persists anything. See the caller (gated on
 * `anyFileWrittenThisRun`) for why this only fires when no write has EVER succeeded this run -
 * a later iteration honestly re-confirming an earlier successful write must not trip this.
 *
 * Requires a file-ish reference (the word "file"/"Datei" or a filename-looking token) near the
 * creation verb, mirroring detectForwardIntentClaim's target check - otherwise "the plan was
 * created" or similar non-file completions would misfire.
 */
export function detectFileCreationClaim(response: string): boolean {
  const fileNoun = /\b(datei|dateien|file|files)\b/i;
  // A leading "/" is optional (both "scripts/build.sh" and the shared-workspace convention
  // "/shared-workspace/calculator/index.html" must match, see filesystem.ts's path convention).
  const filenameLike = /(?:^|[\s"'`(])\/?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.\/-]*\.[A-Za-z0-9]{1,8}\b/;
  if (!fileNoun.test(response) && !filenameLike.test(response)) return false;

  // A gap between the auxiliary/verb and the participle - not just adjacency - because the
  // real-world phrasing puts the path in between: "wurde in <path> erstellt".
  const creationClaim = [
    /\b(wurde|wurden)\b[\s\S]{0,60}\b(erstellt|angelegt|geschrieben|gespeichert)\b/i,
    /\b(ist|sind)\b[\s\S]{0,30}\b(erstellt|angelegt|fertig|gespeichert)\b/i,
    /\b(was|has been|have been)\b[\s\S]{0,30}\b(created|written|saved|generated)\b/i,
    /\b(i|ich)\s+(created|wrote|saved|erstellte?|schrieb|speicherte)\b/i,
  ];
  return creationClaim.some((re) => re.test(response));
}

/**
 * True when a response opens like a finished report to the user ("Here is...", "Das
 * Ergebnis ist...", "Zusammenfassung", ...) rather than narration about work still to do.
 * Shared by the "announced but didn't act" guards (detectForwardIntentClaim) and the
 * tool_staging continuation nudge, so a genuinely complete final answer is never re-nagged
 * just because some other, possibly non-essential, staged chunk was left unread.
 */
export function looksLikeFinalReport(response: string): boolean {
  // Strip leading markdown decoration (headings, bold/italic markers, list bullets, quotes)
  // before anchoring - a real report very often opens with "## News-Bericht ..." or
  // "**Zusammenfassung**" rather than plain prose, and the opener check must still see past
  // that to the actual first word.
  const stripped = response.replace(/^[\s#*_>\-"'`]+/, "");
  const reportOpeners =
    /^\s*(here is|here's|hier ist|hier sind|das ergebnis|das ist|das hier ist|ergebnis|fertig|abgeschlossen|zusammenfassung|übersicht|uebersicht|news-?bericht|bericht|done|the result|the final|ich habe)\b/i;
  return reportOpeners.test(stripped);
}

/**
 * Detects the "announced future work, then stopped" failure mode: the model writes prose
 * COMMITTING to an action ("I will now create X", "I'll edit Y", "als Nächstes schreibe ich
 * Z") but emits no [TOOL:...] marker and no native tool_call, so the promise simply becomes
 * the final answer. Distinct from detectFalseCompletionClaim (which matches PAST-tense fake
 * success) - this one matches FUTURE/INTENT wording. A model that says "I will do X" and
 * then emits the marker is fine (the marker is the execution); this only fires when the
 * intention stands alone with nothing after it.
 *
 * Deliberately narrow so it never nags a legitimate final summary: it requires an intent
 * verb PLUS a concrete target (file/code/command/step/tool), and skips responses that are
 * mostly a final report to the user ("Here is what I changed", "Das Ergebnis ist...").
 * Only ever checked when toolResultsMap.size === 0 for this iteration.
 */
export function detectForwardIntentClaim(response: string): boolean {
  if (response.includes("[TOOL:")) return false; // a real marker is present, handled elsewhere

  // A response that is a pure report/summary is the legitimate end of a run - do not nag it.
  if (looksLikeFinalReport(response)) return false;

  // A long, structured answer (lists, headings, tips) is an informational reply, not a
  // dangling "I'll do X now" promise. Scanning it whole made unrelated words ("Website",
  // "Test", "ich ... zeigen") satisfy target+intent and nag a correct answer into an apology.
  if (response.length > 1200) return false;

  // A promise to act is the END of a turn. Only inspect the tail so wording earlier in the
  // text can't combine with a target word far away from it.
  const fullResponse = response;
  response = response.slice(-400);

  // A closing offer/question ("Soll ich ...?", "Ich kann dir gerne ... zeigen.") is a
  // conversational hand-back to the user, not an announced action.
  const lastSentences = fullResponse.trim().split(/(?<=[.!?])\s+/).slice(-2).join(" ");
  if (/\?\s*$/.test(fullResponse.trim()) || /\b(gerne|if you(?:'d| would)? like|let me know|sag (?:mir )?bescheid|lass mich wissen|möchtest du|moechtest du|would you like|soll ich|want me to)\b/i.test(lastSentences)) {
    return false;
  }

  // The response must reference SOMETHING concrete to act on. This is what separates
  // "I will create the README" (a promise to act) from "I will keep that in mind" (a reply).
  // Two layers: (1) a generic artifact noun (file/code/command/...), and (2) a concrete
  // filename/path with a recognisable extension or a well-known source-file name. The second
  // layer catches "I will create src/index.tsx" even when no generic noun is present.
  const target =
    /\b(file|datei|code|script|folder|ordner|command|befehl|test|component|komponente|module|modul|config|readme|function|funktion|class|klasse|endpoint|route|package|refactor|datei(en)?|verzeichnis(se)?|ordner|projekt|seite|page|website|site|interface|api|schema|migration|seed|fixture|middleware|plugin|extension|library|dependency|import|export|style|layout|template|view|model|controller|service|repository|handler|router|middleware|validator|serializer|adapter|wrapper|proxy|factory|builder|singleton|observer|strategy|decorator|utility|helper|constant|enum|type|interface|struct|trait|mixin)\b/i;
  const filenameTarget =
    /(?:^|[\s\"'`(])(?:[A-Za-z0-9_./-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|svelte|py|go|rs|java|c|h|cpp|hpp|cs|php|rb|swift|kt|kts|scala|sh|bash|zsh|ps1|sql|yaml|yml|toml|json|md|css|scss|less|html|htm|xml|astro|svg|png|jpg|jpeg|gif|webp|ico|woff2?|ttf|eot|wasm|env|ini|cfg|conf|lock|gradle|sbt|cmake|make|dockerfile|nginx\.conf)|\b(?:README|package\.json|tsconfig\.json|vite\.config|webpack\.config|Dockerfile|Makefile|docker-compose\.ya?ml|eslint\.config|prettier\.config|tailwind\.config|postcss\.config|babel\.config|jest\.config|vitest\.config|\.gitignore|\.env|\.editorconfig|\.prettierrc|\.eslintrc)\b)/i;
  const intent =
    /\b(i will|i'll|i am going to|i\s*'?m going to|im going to|let me|let's|let us|i need to|i should|i must|i have to|i shall|i want to|i plan to|i intend to|i aim to|next i('ll)?|now i('ll)?|first i('ll)?|then i('ll)?|finally i('ll)?)\b[\s\S]{0,80}\b(create|write|edit|update|change|modify|fix|add|remove|delete|run|execute|call|open|read|build|generate|install|move|copy|send|post|emit|start|refactor|check|verify|examine|inspect|review|test|compile|deploy|configure|validate|structure|optimize|format|debug|analyze|analyse|search|find|show|display|print|save|load|import|export|convert|transform|compute|calculate|connect|disconnect|merge|push|commit|publish|document|comment|explain|describe|define|implement|integrate|migrate|upgrade|downgrade|patch|rollback|restore|backup|back up|archive|extract|compress|decompress|encrypt|decrypt|sign|monitor|watch|track|prepare|set up|configure|clean|tidy|organize|organise|rename|duplicate|clone|look into|look at|look over|go through|walk through|check out|scan|parse|process|handle|respond|reply|answer|summarize|summarise|outline|sketch|draft|design|architect|plan|schedule|coordinate|orchestrate|automate|script|code|program|develop|engineer|craft|author|compose|assemble|piece together|put together|wire up|hook up|connect up|spin up|stand up|bring up|tear down|shut down|kill|terminate|stop|halt|pause|resume|continue|proceed|advance|move on|go ahead|plough on|carry on|get started|kick off|begin|commence|initiate|launch|roll out|ship|release|stage|prep|bootstrap|scaffold|initialise|initialize|populate|seed|hydrate|fill|inject|register|deregister|unregister|subscribe|unsubscribe|listen|watch|observe|notify|alert|warn|log|trace|profile|benchmark|measure|time|count|tally|total|sum|aggregate|collect|gather|fetch|retrieve|get|pull|push|upload|download|sync|replicate|mirror|backup|restore|snapshot|checkpoint|tag|label|mark|flag|toggle|switch|flip|enable|disable|activate|deactivate|turn on|turn off|power|boot|reboot|restart|reload|refresh|invalidate|purge|flush|clear|wipe|reset|nuke|destroy|obliterate|rewrite|overwrite|replace|substitute|swap|exchange|trade|map|translate|localize|localise|internationalize|internationalise|pluralize|singularize|inflect|decline|conjugate|stem|lemmatize|tokenize|parse|lex|compile|transpile|bundle|minify|uglify|beautify|prettify|lint|typecheck|type-check|type check|check|ensure|assert|confirm|guarantee|verify|validate|audit|review|inspect|examine|scrutinize|scrutinise|analyse|dissect|probe|explore|investigate|research|study|learn|understand|grok|grasp|figure out|work out|sort out|iron out|straighten out|smooth out|clean up|tidy up|polish|refine|improve|enhance|upgrade|augment|extend|expand|grow|scale|shrink|reduce|minimise|minimize|maximize|maximise|optimise|tune|tweak|adjust|calibrate|align|realign|centre|center|left|right|justify|pad|trim|strip|chomp|chop|split|join|concat|concatenate|interpolate|embed|nest|wrap|unwrap|flatten|unroll|zip|unzip|tar|untar|gzip|gunzip|bundle|unbundle|pack|unpack|serialize|deserialize|marshal|unmarshal|encode|decode|encrypt|decrypt|hash|sign|verify|authenticate|authorize|authorise|permit|allow|deny|block|filter|screen|gate|throttle|rate-limit|rate limit|queue|dequeue|enqueue|schedule|dispatch|route|forward|redirect|proxy|tunnel|bridge|relay|broker|mediate|negotiate|handshake|connect|disconnect|open|close|read|write|seek|tell|flush|sync|fsync|fdatasync|mmap|munmap|malloc|free|allocate|deallocate|acquire|release|lock|unlock|mutex|semaphore|signal|wait|notify|broadcast|multicast|unicast|stream|pipe|tee|split|join|multiplex|demultiplex|mux|demux|encode|transcode|resample|upsample|downsample|interpolate|extrapolate|smooth|sharpen|blur|filter|convolve|deconvolve|fft|ifft|dct|idct|quantize|dequantize|compress|decompress)/i;
  // "ausführen" was removed from the verb list below - it is genuinely ambiguous in German
  // ("ich werde das ausführen" = execute it, but "soll ich das näher ausführen?" = elaborate
  // on it, a completely ordinary way to end a conversational answer). The execute-a-task
  // sense stays covered by "führe durch"/"durchführen"/"fuehre aus", which are unambiguous.
  const intentGerman =
    /\b(ich werde|ich moechte|ich muss|ich sollte|ich will|(?:jetzt|nun|dann|zuerst|danach|zunächst|zunaechst|als nächstes|als naechstes|als erstes)\s+(?:werde\s+)?ich|ich\s+\w+\s+(?:jetzt|nun|als nächstes|als naechstes|zuerst))\b[\s\S]{0,80}\b(erstelle|erstellen|schreibe|schreiben|ändere|aendere|ändern|aendern|bearbeite|bearbeiten|aktualisiere|aktualisieren|fixe|fixen|behebe|beheben|repariere|reparieren|korrigiere|korrigieren|hinzufüge|hinzufuege|hinzufügen|hinzufuegen|ergänze|ergaenze|ergänzen|ergaenzen|entferne|entfernen|lösche|loesche|löschen|loeschen|aufrufe|aufrufen|rufe auf|rufen auf|öffne|oeffne|öffnen|oeffnen|lese|lesen|einlesen|durchlese|durchlesen|überfliege|ueberfliege|baue|bauen|generiere|generieren|installiere|installieren|verschiebe|verschieben|kopiere|kopieren|sende|senden|starte|starten|beginne|beginnen|lege an|legen an|lege los|fang an|fange an|fangen an|mach|mache|machen|prüfe|pruefe|prüfen|pruefen|checke|checken|überprüfe|ueberpruefe|kontrolliere|kontrollieren|teste|testen|validiere|validieren|verifiziere|verifizieren|schaue|schauen|gucke|gucken|sehe nach|sehen nach|sieh nach|schaue mir an|gucke mir an|sehe mir an|analysiere|analysieren|untersuche|untersuchen|durchsuche|durchsuchen|finde|finden|suche|suchen|zeige|zeigen|gebe aus|ausgeben|speichere|speichern|sichere|sichern|lade|laden|hochlade|hochladen|downloade|downloaden|importiere|importieren|exportiere|exportieren|konvertiere|konvertieren|transformiere|transformieren|berechne|berechnen|verbinde|verbinden|trenne|trennen|merge|mergen|pushe|pushen|committe|committen|publiziere|publizieren|veröffentliche|veroeffentliche|dokumentiere|dokumentieren|kommentiere|kommentieren|erkläre|erklaere|beschreibe|beschreiben|definiere|definieren|implementiere|implementieren|integriere|integrieren|migriere|migrieren|aktualisiere|updaten|patche|patchen|restore|wiederherstelle|wiederherstellen|backup|sichere|archiviere|archivieren|extrahiere|extrahieren|entpacke|entpacken|packe|packen|komprimiere|komprimieren|dekomprimiere|dekomprimieren|verschlüssele|verschluessele|entschlüssele|entschluessele|signiere|signieren|kompiliere|kompilieren|deploye|deployen|konfiguriere|konfigurieren|optimiere|optimieren|formatiere|formatieren|debugge|debuggen|strukturiere|strukturieren|organisiere|organisieren|bereinige|bereinigen|aufräume|aufraeume|umschreibe|umschreiben|überschreibe|ueberschreibe|ersetze|ersetzen|tausche|tauschen|umbenenne|umbenennen|dupliziere|duplizieren|klone|klonen|erstelle neu|lege neu an|schreibe neu|baue neu|setze auf|aufsetzen|richte ein|einrichten|konfiguriere|mache|tue|tu|erledige|erledigen|führe durch|durchführen|fuehre aus|stoße an|anstossen|triggere|triggern|aktiviere|aktivieren|deaktiviere|deaktivieren|schalte ein|einschalten|schalte aus|ausschalten|starte neu|neustarten|boote|booten|lade neu|neu laden|aktualisiere|bringe auf den neuesten stand)\b/i;

  // Phase commitment: "I'll start the PLAN phase", "beginne mit Phase 2", etc. These are
  // explicit work promises in the phase-based coding workflow and must never become the
  // final answer without an actual phase marker or tool call. Skip the target check here
  // because the phase IS the target — no file/command noun is needed.
  const phaseCommitment =
    /\b(phase|plan|explore|edit|verify|report)\b/i.test(response) &&
    /\b(start|begin|move|beginne|starte|fahre fort|fortsetzen|gehe zu|gehe jetzt|gehe über|gehe ueber|mache weiter|begin with|beginne mit|starte mit|fortfahren|weitermachen|prüfe|pruefe|check|checke|look at|schaue|gucke|sehe nach|schaue nach|gucke nach|analysiere|untersuche|erkunde|exploriere|evaluiere|bewerte|plane|plane jetzt|entwerfe|designe|editiere|bearbeite jetzt|verifiziere|teste jetzt|reporte|berichte|fasse zusammen|dokumentiere|protokolliere|mache den|mach den|fang den|beginne den|starte den|fahre mit|mache beim|mach beim|jetzt kommt|nun kommt|kommt jetzt|kommt nun|geht los|geht's los|los geht|fangen wir an|legen wir los|packen wir|machen wir|lasst uns|lass uns|lasst mal|lass mal)\b/i.test(response);

  // Intent verb AND (a concrete target (generic noun OR filename) OR a phase commitment).
  // The target check keeps this from firing on a plain conversational "I will answer your
  // question". Phase commitment overrides it because committing to a phase IS an explicit
  // work promise that the run loop must not silently accept as a final answer.
  const hasTarget = target.test(response) || filenameTarget.test(response) || phaseCommitment;
  return hasTarget && (intent.test(response) || intentGerman.test(response));
}

/**
 * True if `text` is (or is dominated by) a JSON object using the reflection evaluation
 * schema - "quality"/"issues"/"suggestions"/"shouldRetry" - rather than prose. Used to stop
 * a confused reflection-pass model from having its own self-critique JSON adopted as the
 * user-facing response (see Reflection & Self-Improvement Loop).
 */
export function looksLikeReflectionSchemaLeak(text: string): boolean {
  const trimmed = text.trim();
  const candidate = trimmed.startsWith("```")
    ? trimmed.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim()
    : trimmed;
  if (!candidate.startsWith("{") || !candidate.endsWith("}")) return false;

  try {
    const parsed = JSON.parse(candidate) as Record<string, unknown>;
    if (parsed && typeof parsed === "object") {
      const keys = Object.keys(parsed);
      const schemaKeyHits = ["quality", "issues", "suggestions", "shouldRetry"].filter((k) =>
        keys.includes(k)
      ).length;
      return schemaKeyHits >= 2;
    }
  } catch {
    // Not valid JSON at all - not a schema leak, just an unusual (but real) answer.
  }
  return false;
}
