// Short human wording for tool activity shown in the chat panel.

const clip = (text, max = 50) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export function toolLabel(name, args = {}) {
  const title = typeof args.modification?.title === "string" ? clip(args.modification.title) : "";
  switch (name) {
    case "list_tabs":
      return "looking at your tabs…";
    case "read_page":
      return "reading the page…";
    case "find_elements":
      return typeof args.text === "string" && args.text ? `looking for “${clip(args.text, 30)}”…` : "looking for elements…";
    case "get_user_selection":
      return "checking what you picked…";
    case "screenshot":
      return "taking a screenshot…";
    case "preview_modification":
      return title ? `previewing ${title}…` : "previewing the change…";
    case "clear_preview":
      return "clearing the preview…";
    case "save_modification":
      return title ? `saving ${title}…` : "saving the change…";
    case "list_modifications":
      return "checking saved changes…";
    case "set_modification_enabled":
      return args.enabled ? "turning a change on…" : "turning a change off…";
    case "delete_modification":
      return "deleting a change…";
    default:
      return `${name.replaceAll("_", " ")}…`;
  }
}

const firstText = (result) => result?.content?.find((c) => c.type === "text")?.text ?? "";

/**
 * What the activity line should say once the tool finished. Preview and save results start with a
 * one-line summary ("Preview of "Hide Shorts": 37 elements matched."), which is shown as is.
 */
export function toolOutcome(name, result) {
  const line = firstText(result).split("\n")[0].split(/\.(?:\s|$)/)[0];
  if (result?.isError) return `failed — ${clip(line, 80)}`;
  return name === "preview_modification" || name === "save_modification" ? clip(line, 90) : null;
}
