import { eightfold } from "../eightfold/index.ts";

/** Starbucks careers, an Eightfold PCSX site (robots.txt allows `/api/pcsx`). */
export const starbucks = eightfold({
  id: "starbucks",
  name: "Starbucks",
  host: "apply.starbucks.com",
  domain: "starbucks.com",
});

/** Source fields intentionally ignored; see the shared Eightfold list. */
export { IGNORED_FIELDS } from "../eightfold/index.ts";
