import { eightfold } from "../eightfold/index.ts";

/** Qualcomm careers, an Eightfold PCSX site (robots.txt allows `/api/pcsx`). */
export const qualcomm = eightfold({
  id: "qualcomm",
  name: "Qualcomm",
  host: "careers.qualcomm.com",
  domain: "qualcomm.com",
  // Qualcomm answers 429 "Please try again later" to the timestamp sort; its count still answers.
  sort: "",
});
