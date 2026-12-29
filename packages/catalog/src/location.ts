import type { JobLocation } from "@tallo/contracts";
import countries from "i18n-iso-countries";
import en from "i18n-iso-countries/langs/en.json" with { type: "json" };

countries.registerLocale(en);

/** Country names the ISO name tables do not cover, as sources write them. Keys have no trailing dot (it is stripped). */
const ALIASES: Record<string, string> = {
  usa: "US",
  us: "US",
  "u.s": "US",
  "u.s.a": "US",
  america: "US",
  "united states of america": "US",
  uk: "GB",
  "u.k": "GB",
  england: "GB",
  scotland: "GB",
  wales: "GB",
  "northern ireland": "GB",
  "great britain": "GB",
  uae: "AE",
  korea: "KR",
  "south korea": "KR",
  "korea (republic of)": "KR",
  "korea (south)": "KR",
  italia: "IT",
  "france, metropolitan": "FR",
  méxico: "MX",
  bosnia: "BA",
  "bosnia & herzegovina": "BA",
  turkiye: "TR",
  "china-hong kong (sar)": "HK",
  "chinese mainland": "CN",
  "taiwan, china": "TW",
  "chinese taiwan": "TW",
  "taiwan/chinese taipei": "TW",
  "czech republic": "CZ",
  czechia: "CZ",
  "the netherlands": "NL",
  deutschland: "DE",
  türkiye: "TR",
  turkey: "TR",
  "hong kong": "HK",
  "puerto rico": "PR",
  russia: "RU",
  "viet nam": "VN",
  laos: "LA",
  syria: "SY",
  moldova: "MD",
  brunei: "BN",
  macau: "MO",
  macao: "MO",
  burma: "MM",
  macedonia: "MK",
  swaziland: "SZ",
  "hong kong sar": "HK",
};

/** The code itself when it is an assigned ISO 3166-1 alpha-2 code (uppercase, as stated), else undefined. */
export const isoAlpha2 = (code: string): string | undefined =>
  /^[A-Z]{2}$/.test(code) && countries.isValid(code) ? code : undefined;

/** ISO 3166-1 alpha-2 for a country the source named (an alpha-2 or alpha-3 code, or an English name). Undefined when unknown. */
function countryCodeFor(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const key = name.trim().toLowerCase().replace(/\.$/, "");
  const alias = ALIASES[key];
  if (alias) return alias;
  if (/^[a-z]{2}$/.test(key))
    return countries.isValid(key.toUpperCase()) ? key.toUpperCase() : undefined;
  if (/^[a-z]{3}$/.test(key)) return countries.alpha3ToAlpha2(key.toUpperCase());
  return countries.getAlpha2Code(name.trim(), "en");
}

/**
 * A place as the source stated it: its own text plus the structured fields the source gave (city, region,
 * country, remote, primary). Nothing is parsed out of the text, so a place with no structured fields stays
 * unknown. A country name only becomes a code through the ISO tables.
 */
export function sourceLocation(text: string, hints: Partial<JobLocation> = {}): JobLocation {
  const countryCode = countryCodeFor(hints.countryCode) ?? countryCodeFor(hints.country);
  const out: JobLocation = { ...hints, text: text.replace(/\s+/g, " ").trim() };
  if (countryCode === undefined) delete out.countryCode;
  else out.countryCode = countryCode;
  return out;
}
