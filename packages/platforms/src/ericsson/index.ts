import { eightfold } from "../eightfold/index.ts";

/** Ericsson careers, an Eightfold PCSX site (robots.txt allows `/api/pcsx`). */
export const ericsson = eightfold({
  id: "ericsson",
  name: "Ericsson",
  host: "jobs.ericsson.com",
  domain: "ericsson.com",
});

/** Source fields intentionally ignored; see the shared Eightfold list. */
export { IGNORED_FIELDS } from "../eightfold/index.ts";
