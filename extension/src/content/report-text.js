// Plain-text form of an engine report, for the agent (and, via its first line, the panel).

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function describeReport(report, warnings = []) {
  const rules = report.rules ?? [];
  const matched = rules.reduce((sum, rule) => sum + (rule.matched ?? 0), 0);
  const parts = [];
  if (report.cssApplied) parts.push("CSS applied");
  if (rules.length) parts.push(`${plural(matched, "element")} matched by ${plural(rules.length, "rule")}`);
  const summary = parts.length ? parts.join("; ") : "nothing was applied";
  const lines = [`Preview of "${report.title}": ${summary}.`];

  for (const rule of rules) {
    const outcome = rule.error ? `error: ${rule.error}` : rule.matched ? `${plural(rule.matched, "match")}` : "0 matches (the selector may be wrong)";
    lines.push(`- rule ${rule.index} ${rule.action} \`${rule.selector}\`: ${outcome}`);
  }
  for (const error of report.errors ?? []) lines.push(`Error: ${error}`);
  for (const warning of warnings) lines.push(`Warning: ${warning}`);
  lines.push("The preview is temporary: call save_modification to keep it, or clear_preview to remove it.");
  return lines.join("\n");
}
