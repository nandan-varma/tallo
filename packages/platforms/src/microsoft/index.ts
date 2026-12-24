import { eightfold } from "../eightfold/index.ts";

/** Microsoft careers, an Eightfold PCSX site. */
export const microsoft = eightfold({
  id: "microsoft",
  name: "Microsoft",
  host: "apply.careers.microsoft.com",
  domain: "microsoft.com",
});

/** Source fields intentionally ignored; see the shared Eightfold list. */
export { IGNORED_FIELDS } from "../eightfold/index.ts";
