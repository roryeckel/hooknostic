// Hook files and commands the Copilot surface probes write into a scratch
// project, built without side effects so a test can parse them. A scratch path
// may hold any character a file name allows (an apostrophe, a backslash, a
// double quote on POSIX), so every word is quoted for the shell that runs it
// and every YAML value is encoded, never spliced in.

/** One word for POSIX sh: single-quoted, each ' written as '\''. */
export function posixWord(word) {
  return `'${String(word).replaceAll("'", "'\\''")}'`;
}

/** One word for PowerShell: single-quoted (no expansion), each ' doubled. */
export function powershellWord(word) {
  return `'${String(word).replaceAll("'", "''")}'`;
}

/** `parts` as a POSIX sh command line. */
export function posixCommand(parts) {
  return parts.map(posixWord).join(" ");
}

/** `parts` as a PowerShell command line, through the call operator. */
export function powershellCommand(parts) {
  return `& ${parts.map(powershellWord).join(" ")}`;
}

/**
 * A YAML scalar for `value`: JSON's string syntax is YAML's double-quoted
 * scalar, so any character survives.
 */
function yamlString(value) {
  return JSON.stringify(value);
}

/**
 * A custom agent whose frontmatter Stop hook runs `parts` (the command and its
 * arguments, paths among them), for surface-probe.mjs `subagent-stop`:
 * `command` for POSIX hosts and `windows` for PowerShell.
 *
 * @param {string[]} parts
 * @returns {string}
 */
export function scopedStopAgentFile(parts) {
  return [
    "---",
    "name: probe",
    "description: Probe agent whose scoped Stop hook always blocks.",
    "hooks:",
    "  Stop:",
    "    - type: command",
    `      command: ${yamlString(posixCommand(parts))}`,
    `      windows: ${yamlString(powershellCommand(parts))}`,
    "---",
    "Reply with the word ready.",
    "",
  ].join("\n");
}
