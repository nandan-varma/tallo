import { eightfold } from "../eightfold/index.ts";

/** Qualcomm careers, an Eightfold PCSX site (robots.txt allows `/api/pcsx`). */
export const qualcomm = eightfold({
  id: "qualcomm",
  name: "Qualcomm",
  host: "careers.qualcomm.com",
  domain: "qualcomm.com",
});

/** Source fields intentionally ignored; see the shared Eightfold list. */
export { IGNORED_FIELDS } from "../eightfold/index.ts";
