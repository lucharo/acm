// `acm project`: keep the documents, sources and notes of one piece of writing together
// (ADR-0008). Works with or without an editor open; it never writes a document.

import {
  addDocuments,
  createProject,
  listProjects,
  ProjectError,
  readProject,
  removeDocuments,
  removeProject,
  type ProjectContents,
} from "../server/projects";

export type ProjectCommand =
  | { action: "list"; json: boolean }
  | { action: "show"; name: string; json: boolean }
  | { action: "new"; name: string; folder?: string; about?: string }
  | { action: "add"; name: string; files: string[] }
  | { action: "remove"; name: string; files: string[] };

const OPTIONS: Record<ProjectCommand["action"], string[]> = {
  list: ["--json"],
  show: ["--json"],
  new: ["--folder", "--about"],
  add: [],
  remove: [],
};

const isAction = (value: string): value is ProjectCommand["action"] => Object.hasOwn(OPTIONS, value);

export function parseProject(argv: string[]): ProjectCommand | { error: string } {
  const [action = "list", ...rest] = argv[0]?.startsWith("-") ? ["list", ...argv] : argv;
  if (!isAction(action)) {
    return { error: `unknown command ${action} (use list, show, new, add or remove)` };
  }
  const values: string[] = [];
  const options: Record<string, string> = {};
  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index];
    if (value === "--") {
      values.push(...rest.slice(index + 1));
      break;
    }
    if (!value.startsWith("-")) {
      values.push(value);
      continue;
    }
    if (!OPTIONS[action].includes(value)) return { error: `${action}: unknown option ${value}` };
    if (value === "--json") {
      options[value] = "";
      continue;
    }
    const next = rest[index + 1];
    if (next === undefined || next.startsWith("-")) {
      return { error: `${action}: ${value} requires ${value === "--folder" ? "a folder" : "some text"}` };
    }
    options[value] = next;
    index += 1;
  }

  const [name, ...files] = values;
  const json = "--json" in options;
  if (action === "list") return name === undefined ? { action, json } : { error: "list: takes no name" };
  if (name === undefined) return { error: `${action}: name the project` };
  if (action === "add" || action === "remove") {
    if (action === "add" && !files.length) return { error: "add: name the documents to add" };
    return { action, name, files };
  }
  if (files.length) return { error: `${action}: takes one name; put a name with spaces in quotes` };
  if (action === "show") return { action, name, json };
  return { action, name, folder: options["--folder"], about: options["--about"] };
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

function describe(project: ProjectContents): string {
  const lines = [project.name, ...(project.about ? [project.about] : []), project.folder];
  if (project.documents.length) lines.push("", "Documents");
  for (const document of project.documents) {
    lines.push(`  ${document.path}  ${document.modifiedAt ? count(document.words, "word") : "(missing)"}`);
  }
  if (project.sources.length) lines.push("", "Sources");
  for (const source of project.sources) {
    const where = source.url ?? source.path;
    lines.push(`  ${source.title === where ? where : `${source.title}  ${where}`}${source.why ? `: ${source.why}` : ""}`);
  }
  if (project.notes.length) lines.push("", "Notes");
  for (const note of project.notes) lines.push(`  ${note.path}  ${note.title}`);
  return lines.join("\n");
}

async function run(command: ProjectCommand): Promise<string> {
  switch (command.action) {
    case "list": {
      const projects = listProjects();
      if (command.json) return JSON.stringify(projects, null, 2);
      if (!projects.length) return 'No projects yet. Start one: acm project new "My article"';
      return projects.map((project) => `${project.name}  ${project.folder}`).join("\n");
    }
    case "show": {
      const project = await readProject(command.name);
      return command.json ? JSON.stringify(project, null, 2) : describe(project);
    }
    case "new": {
      const project = createProject(command);
      return `Created "${project.name}" in ${project.folder}`;
    }
    case "add":
      return addDocuments(command.name, command.files).map((path) => `Added ${path}`).join("\n");
    case "remove": {
      if (command.files.length) {
        return removeDocuments(command.name, command.files).map((path) => `Took out ${path}; the file stays`).join("\n");
      }
      const project = removeProject(command.name);
      return `Forgot "${project.name}". Its files stay in ${project.folder}`;
    }
  }
}

/** The exit code: 0, or 1 when ACM refused. */
export async function runProject(command: ProjectCommand): Promise<number> {
  try {
    console.log(await run(command));
    return 0;
  } catch (error) {
    if (!(error instanceof ProjectError)) throw error;
    console.error(`acm project: ${error.message}`);
    return 1;
  }
}
