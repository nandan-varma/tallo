import { eightfold } from "../eightfold/index.ts";

/** Morgan Stanley careers, an Eightfold PCSX site (robots.txt allows `/api/pcsx`). */
export const morganstanley = eightfold({
  id: "morganstanley",
  name: "Morgan Stanley",
  host: "morganstanley.eightfold.ai",
  domain: "morganstanley.com",
});

/** Source fields intentionally ignored; see the shared Eightfold list. */
export { IGNORED_FIELDS } from "../eightfold/index.ts";
