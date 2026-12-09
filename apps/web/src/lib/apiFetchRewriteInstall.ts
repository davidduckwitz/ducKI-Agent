// Side-effect module, imported FIRST in main.tsx. ES imports run before the importing module's
// body, so calling installApiFetchRewrite() in main.tsx's body came too late for modules that
// fetch while loading (petStore's hydration sent /api/settings/... unprefixed - wrong under a
// remote backend or a proxy prefix like HA Ingress).
import { installApiFetchRewrite } from "./apiFetchRewrite";

installApiFetchRewrite();
