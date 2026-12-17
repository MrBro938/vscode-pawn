import {
  CompletionItem,
  CompletionItemKind,
  Definition,
  Location,
  ParameterInformation,
} from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";

import { tokenizePawn } from "./symbols";

export interface PawnFunction {
  uri: string;
  completion: CompletionItem;
  definition: Definition;
  params?: ParameterInformation[];
}

export interface FindFunctionIdentifierResult {
  identifier: string;
  parameterIndex: number;
}

export let functionTokens: Map<string, PawnFunction> = new Map();
export const functionTokensByUri: Map<string, Map<string, PawnFunction>> = new Map();

/**
 * Split Pawn parameters on commas outside brace-delimited tag sets.
 * For example, "{Float, bool, _}:..." is one variadic parameter.
 */
const splitPawnParameterList = (parameterText: string): string[] => {
  const parameters: string[] = [];
  let braceDepth = 0;
  let parameterStart = 0;

  for (let index = 0; index < parameterText.length; index++) {
    const character = parameterText[index];
    if (character === "{") {
      braceDepth++;
    } else if (character === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
    } else if (character === "," && braceDepth === 0) {
      const parameter = parameterText.slice(parameterStart, index).trim();
      if (parameter) parameters.push(parameter);
      parameterStart = index + 1;
    }
  }

  const lastParameter = parameterText.slice(parameterStart).trim();
  if (lastParameter) parameters.push(lastParameter);
  return parameters;
};

export const createPawnFunctionIndex = (
  textDocument: TextDocument
): Map<string, PawnFunction> => {
  const regex = /^(?:(forward|native|stock)\s+)?(\S+)\((.*?)\)/;
  const content = textDocument.getText();
  const documentFunctions = new Map<string, PawnFunction>();
  let lineStart = 0;
  let lineNumber = 0;

  while (lineStart <= content.length) {
    const lineEndIndex = content.indexOf("\n", lineStart);
    const lineEnd = lineEndIndex === -1 ? content.length : lineEndIndex;
    const line = content.slice(lineStart, lineEnd).replace(/\r$/, "");
    const match = regex.exec(line);

    if (match) {
      const qualifiedName = match[2];
      const definitionName = qualifiedName.slice(qualifiedName.lastIndexOf(":") + 1);
      const documentation = findFunctionDocumentation(content, lineStart) || "";
      const completion: CompletionItem = {
        label: qualifiedName + "(" + match[3] + ")",
        kind: CompletionItemKind.Function,
        insertText: qualifiedName + "(" + match[3] + ")",
        documentation: documentation.slice(0, 2048),
      };
      const definitionStart = line.indexOf(definitionName);
      const definition: Definition = Location.create(textDocument.uri, {
        start: { line: lineNumber, character: definitionStart },
        end: { line: lineNumber, character: definitionStart + definitionName.length },
      });
      const params: ParameterInformation[] = match[3].trim().length > 0
        ? splitPawnParameterList(match[3]).map((value) => ({ label: value }))
        : [];
      const pwnFun: PawnFunction = {
        uri: textDocument.uri,
        definition,
        completion,
        params,
      };

      // Preserve the original case-sensitive Map semantics: same-case
      // declarations overwrite the value without changing insertion order.
      const indexPos = qualifiedName.indexOf(":");
      const mapName = indexPos !== -1
        ? qualifiedName.slice(indexPos + 1)
        : qualifiedName;
      documentFunctions.set(mapName, pwnFun);
    }

    if (lineEndIndex === -1) break;
    lineStart = lineEndIndex + 1;
    lineNumber++;
  }

  return documentFunctions;
};

export const parseFunctions = (textDocument: TextDocument) => {
  const documentFunctions = createPawnFunctionIndex(textDocument);
  if (documentFunctions.size === 0) return;

  functionTokensByUri.set(textDocument.uri, documentFunctions);
  documentFunctions.forEach((value, key) => {
    if (functionTokens.get(key) === undefined) functionTokens.set(key, value);
  });
};

/**
 * Extract the immediately preceding block comment using the same adjacency
 * rule as the legacy parser, without retaining documentation for other files.
 */
const findFunctionDocumentation = (
  content: string,
  lineStart: number
): string | undefined => {
  if (lineStart <= 0) return undefined;

  const previousLineStart = content.lastIndexOf("\n", lineStart - 2) + 1;
  const previousLine = content.slice(previousLineStart, lineStart - 1)
    .replace(/\r$/, "");
  if (!previousLine.includes("*/")) return undefined;

  let currentLineEnd = lineStart - 1;
  let openingStart = -1;
  while (currentLineEnd >= 0) {
    const currentLineStart = content.lastIndexOf("\n", currentLineEnd - 1) + 1;
    const currentLine = content.slice(currentLineStart, currentLineEnd)
      .replace(/\r$/, "");
    const openingIndex = currentLine.indexOf("/*");
    if (openingIndex >= 0) {
      openingStart = currentLineStart + openingIndex;
      break;
    }
    if (currentLineStart === 0) break;
    currentLineEnd = currentLineStart - 1;
  }

  if (openingStart < 0) return undefined;
  return content.slice(openingStart, lineStart)
    .replace("/*", "")
    .replace("*/", "")
    .trim() || undefined;
};

/**
 * Find one function declaration without materializing an index for the entire file.
 * Used by cross-file navigation so a search can stop at the first matching file.
 *
 * When a file has both a forward prototype and a later implementation, retain
 * the last declaration, matching the old per-file Map overwrite behavior.
 */
export const findPawnFunctionByName = (
  textDocument: TextDocument,
  identifier: string
): PawnFunction | undefined => {
  const targetName = identifier.toLowerCase();
  const content = textDocument.getText();
  const regex = /^(?:(forward|native|stock)\s+)?(\S+)\((.*?)\)/;
  let lineStart = 0;
  let lineNumber = 0;
  let found: PawnFunction | undefined;
  let winningCaseName: string | undefined;

  while (lineStart <= content.length) {
    const lineEndIndex = content.indexOf("\n", lineStart);
    const lineEnd = lineEndIndex === -1 ? content.length : lineEndIndex;
    const line = content.slice(lineStart, lineEnd).replace(/\r$/, "");
    const match = regex.exec(line);

    if (match) {
      const qualifiedName = match[2];
      const definitionName = qualifiedName.slice(qualifiedName.lastIndexOf(":") + 1);
      if (definitionName.toLowerCase() === targetName) {
        if (winningCaseName === undefined) winningCaseName = definitionName;
        if (definitionName === winningCaseName) {
        const nameCharacter = line.indexOf(definitionName);
        const parameterText = match[3];
        const params: ParameterInformation[] = parameterText.trim().length > 0
          ? splitPawnParameterList(parameterText).map((value) => ({ label: value }))
          : [];
        const documentation = findFunctionDocumentation(content, lineStart);

        found = {
          uri: textDocument.uri,
          completion: {
            label: qualifiedName + "(" + parameterText + ")",
            kind: CompletionItemKind.Function,
            insertText: qualifiedName + "(" + parameterText + ")",
            documentation: documentation?.slice(0, 2048),
          },
          definition: Location.create(textDocument.uri, {
            start: { line: lineNumber, character: nameCharacter },
            end: { line: lineNumber, character: nameCharacter + definitionName.length },
          }),
          params,
        };
        }
      }
    }

    if (lineEndIndex === -1) break;
    lineStart = lineEndIndex + 1;
    lineNumber++;
  }

  return found;
};

export const findFunctionIdentifier = (
  content: string,
  cursorIndex: number
): FindFunctionIdentifierResult => {
  const allTokens = tokenizePawn(content);
  const containingToken = allTokens.find((token) =>
    cursorIndex >= token.start &&
    cursorIndex < token.end &&
    (token.kind === "comment" || token.kind === "string")
  );
  if (containingToken) return { identifier: "", parameterIndex: 0 };

  const tokens = allTokens.filter((token) =>
    token.start < cursorIndex &&
    token.kind !== "comment" &&
    token.kind !== "string"
  );

  type Delimiter = "(" | "[" | "{";
  interface CallContext {
    delimiter: Delimiter;
    identifier: string;
    parameterIndex: number;
  }
  const stack: CallContext[] = [];

  tokens.forEach((token, index) => {
    if (token.kind !== "punctuation") return;

    if (token.value === "(" || token.value === "[") {
      const previous = tokens[index - 1];
      stack.push({
        delimiter: token.value,
        identifier: previous?.kind === "identifier" ? previous.value : "",
        parameterIndex: 0,
      });
      return;
    }

    if (token.value === "{") {
      stack.push({ delimiter: "{", identifier: "", parameterIndex: 0 });
      return;
    }

    if (token.value === ")" || token.value === "]" || token.value === "}") {
      const expected = token.value === ")" ? "(" : token.value === "]" ? "[" : "{";
      if (stack[stack.length - 1]?.delimiter === expected) stack.pop();
      return;
    }

    const active = stack[stack.length - 1];
    if (token.value === "," && active && active.delimiter !== "{") {
      active.parameterIndex++;
      return;
    }

    // A semicolon ends an expression unless it belongs to a parenthesized
    // construct such as a for-loop header.
    if (
      token.value === ";" &&
      !stack.some((context) => context.delimiter === "(" || context.delimiter === "[")
    ) {
      stack.length = 0;
    }
  });

  for (let index = stack.length - 1; index >= 0; index--) {
    const context = stack[index];
    if (
      (context.delimiter === "(" || context.delimiter === "[") &&
      context.identifier
    ) {
      return {
        identifier: context.identifier,
        parameterIndex: context.parameterIndex,
      };
    }
  }

  return { identifier: "", parameterIndex: 0 };
};
