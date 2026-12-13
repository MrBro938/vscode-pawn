import {
  CompletionItem,
  CompletionItemKind,
  Definition,
  Location,
} from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";

export interface PawnDefinition {
  uri: string;
  completion: CompletionItem;
  definition: Definition;
}

export const definitionTokens: Map<string, PawnDefinition[]> = new Map();


/** Find one exact-name #define without retaining every directive in the file. */
export const findPawnDefinitionByName = (
  textDocument: TextDocument,
  identifier: string
): PawnDefinition | undefined => {
  const regexDefine = /^\s*#define\s+([A-Za-z_][A-Za-z0-9_]*)/;
  const content = textDocument.getText();
  let lineStart = 0;
  let lineIndex = 0;

  while (lineStart <= content.length) {
    const lineEndIndex = content.indexOf("\n", lineStart);
    const lineEnd = lineEndIndex === -1 ? content.length : lineEndIndex;
    const line = content.slice(lineStart, lineEnd).replace(/\r$/, "");
    const match = regexDefine.exec(line);

    if (match && match[1] === identifier) {
      const name = match[1];
      const character = line.indexOf(name);
      return {
        uri: textDocument.uri,
        completion: {
          label: name,
          kind: CompletionItemKind.Text,
          insertText: name,
        },
        definition: Location.create(textDocument.uri, {
          start: { line: lineIndex, character },
          end: { line: lineIndex, character: character + name.length },
        }),
      };
    }

    if (lineEndIndex === -1) break;
    lineStart = lineEndIndex + 1;
    lineIndex++;
  }

  return undefined;
};

export const createPawnDefinitionIndex = (
  textDocument: TextDocument
): Map<string, PawnDefinition> => {
  const regexDefine = /^\s*#define\s+([A-Za-z_][A-Za-z0-9_]*)/;
  const content = textDocument.getText();
  const definitions = new Map<string, PawnDefinition>();
  let lineStart = 0;
  let lineIndex = 0;

  while (lineStart <= content.length) {
    const lineEndIndex = content.indexOf("\n", lineStart);
    const lineEnd = lineEndIndex === -1 ? content.length : lineEndIndex;
    const line = content.slice(lineStart, lineEnd).replace(/\r$/, "");
    const match = regexDefine.exec(line);

    if (match && !definitions.has(match[1])) {
      const name = match[1];
      const character = line.indexOf(name);

      definitions.set(name, {
        uri: textDocument.uri,
        completion: {
          label: name,
          kind: CompletionItemKind.Text,
          insertText: name,
        },
        definition: Location.create(textDocument.uri, {
          start: { line: lineIndex, character },
          end: { line: lineIndex, character: character + name.length },
        }),
      });
    }

    if (lineEndIndex === -1) break;
    lineStart = lineEndIndex + 1;
    lineIndex++;
  }

  return definitions;
};

export const parseDefinitions = (textDocument: TextDocument) => {
  const regexDefine = /^\s*#define\s+([A-Za-z_][A-Za-z0-9_]*)/;
  const lines = textDocument.getText().split("\n");
  const definitions: PawnDefinition[] = [];

  lines.forEach((line, lineIndex) => {
    const match = regexDefine.exec(line);
    if (!match) return;

    const name = match[1];
    const character = line.indexOf(name);

    definitions.push({
      uri: textDocument.uri,
      completion: {
        label: name,
        kind: CompletionItemKind.Text,
        insertText: name,
      },
      definition: Location.create(textDocument.uri, {
        start: { line: lineIndex, character },
        end: { line: lineIndex, character: character + name.length },
      }),
    });
  });

  definitionTokens.set(textDocument.uri, definitions);
};
