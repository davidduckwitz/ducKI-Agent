/**
 * Instructions a client attaches to one chat turn (today: the voice workspace's answer-format
 * hint). They must reach the model as instructions, never as part of what the user asked:
 * appended to the user's text they were persisted into the transcript, echoed back (and read
 * aloud) by the model, and treated as "requirements" by reflection/verify, whose rewrites then
 * replaced the real answer.
 *
 * Current clients send them in a separate field. Older builds (e.g. an installed voice PWA)
 * still append a trailing "\n\n[Voice-Modus: ...]" block, which is split off here.
 */
const LEGACY_VOICE_BLOCK = /\n\n\[(Voice-Modus:[\s\S]*?)\]\s*$/;

export function splitClientTurnInstructions(
  message: string,
  turnInstructions?: unknown
): { message: string; turnInstructions?: string } {
  const parts: string[] = [];
  if (typeof turnInstructions === "string" && turnInstructions.trim()) parts.push(turnInstructions.trim());

  let text = message;
  const legacy = LEGACY_VOICE_BLOCK.exec(text);
  if (legacy) {
    text = text.slice(0, legacy.index).trimEnd();
    if (parts.length === 0) parts.push(legacy[1]!.trim());
  }

  return parts.length > 0 ? { message: text, turnInstructions: parts.join("\n\n") } : { message: text };
}
