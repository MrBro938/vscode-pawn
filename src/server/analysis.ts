import { PawnToken, tokenizePawn } from "./symbols";

export type PawnSymbolKind =
  | "function"
  | "macro"
  | "global"
  | "local"
  | "parameter"
  | "enum"
  | "enumMember"
  | "type";

export interface PawnParameter {
  name?: string;
  tag?: string;
  isArray?: boolean;
  detail: string;
}

export interface PawnSymbol {
  name: string;
  kind: PawnSymbolKind;
  start: number;
  end: number;
  scopeStart: number;
  scopeEnd: number;
  isArray?: boolean;
  /** Pawn tag annotation. For functions, this is the declared return tag. */
  tag?: string;
  /** Tag inferred conservatively from an initializer or consistent return expressions. */
  inferredTag?: string;
  /** Declared parameters, retained for definitions and prototypes alike. */
  parameters?: PawnParameter[];
  detail?: string;
  /** Explicit numeric value assigned to an enum member. */
  value?: string;
  /** Pawn preprocessor placeholders in the macro pattern, e.g. ["%1", "%2"]. */
  macroParameters?: string[];
  /** The pattern suffix immediately following the macro name, e.g. "(%1,%2)" or "[%1]". */
  macroPattern?: string;
  /** Text substituted by the preprocessor when the macro is invoked. */
  macroReplacement?: string;
  /** Documentation comment immediately preceding the #define directive. */
  documentation?: string;
}

export interface PawnAnalysis {
  text: string;
  tokens: PawnToken[];
  symbols: PawnSymbol[];
  /** Case-sensitive symbol buckets used by navigation and semantic resolution. */
  symbolsByName?: ReadonlyMap<string, readonly PawnSymbol[]>;
}

export interface PawnAnalysisProfiler {
  start(): number;
  end(name: string, startedAt: number): void;
  count(name: string, amount?: number): void;
}

interface FunctionRegion {
  name: string;
  start: number;
  end: number;
  openToken: number;
  closeToken: number;
}

const keywords = new Set([
  "if", "else", "while", "for", "do", "switch", "case", "default",
  "return", "break", "continue", "goto", "new", "const", "static",
  "public", "stock", "native", "forward", "enum", "sizeof", "state",
  "true", "false", "defined", "operator", "assert", "exit", "sleep",
  "tagof", "and", "or", "not", "decl", "char", "bool"
]);

const isPunctuation = (token: PawnToken | undefined, value: string) =>
  token !== undefined && token.kind === "punctuation" && token.value === value;

const findMatching = (
  tokens: PawnToken[],
  startIndex: number,
  open: string,
  close: string
): number => {
  let depth = 0;
  for (let index = startIndex; index < tokens.length; index++) {
    if (isPunctuation(tokens[index], open)) depth++;
    else if (isPunctuation(tokens[index], close)) {
      depth--;
      if (depth === 0) return index;
    }
  }
  return -1;
};

const addSymbol = (
  symbols: PawnSymbol[],
  symbol: PawnSymbol
) => {
  if (symbol.start < 0 || symbol.end <= symbol.start) return;
  symbols.push(symbol);
};

const linePrefix = (text: string, offset: number): string => {
  const lineStart = text.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
  return text.slice(lineStart, offset);
};

const looksLikeFunctionDeclaration = (
  text: string,
  tokens: PawnToken[],
  index: number,
  closeParen: number
): boolean => {
  const token = tokens[index];
  const prefix = linePrefix(text, token.start);
  if (!/^\s*(?:(?:public|stock|static|native|forward)\s+|[A-Za-z_@][A-Za-z0-9_@]*:\s*)*$/.test(prefix)) {
    return false;
  }

  let next = closeParen + 1;
  while (next < tokens.length && tokens[next].kind === "comment") next++;
  if (isPunctuation(tokens[next], ":")) next += 2; // optional state name
  if (isPunctuation(tokens[next], "{")) return true;

  // Semicolon-terminated declarations must be explicit prototypes; otherwise
  // a call at file scope could be mistaken for a function declaration.
  if (isPunctuation(tokens[next], ";")) {
    return /\b(?:forward|native|stock)\s+/.test(prefix);
  }

  // A function body may put its opening brace on the next line.
  if (next < tokens.length && tokens[next].value === "{") return true;
  return false;
};

const splitTopLevel = (
  tokens: PawnToken[],
  start: number,
  end: number,
  delimiter: string
): Array<[number, number]> => {
  const result: Array<[number, number]> = [];
  let segmentStart = start;
  let round = 0;
  let square = 0;
  let curly = 0;

  for (let index = start; index < end; index++) {
    const token = tokens[index];
    if (isPunctuation(token, "(")) round++;
    else if (isPunctuation(token, ")")) round--;
    else if (isPunctuation(token, "[")) square++;
    else if (isPunctuation(token, "]")) square--;
    else if (isPunctuation(token, "{")) curly++;
    else if (isPunctuation(token, "}")) curly--;

    if (
      isPunctuation(token, delimiter) &&
      round === 0 && square === 0 && curly === 0
    ) {
      result.push([segmentStart, index]);
      segmentStart = index + 1;
    }
  }

  if (segmentStart < end) result.push([segmentStart, end]);
  return result;
};

const getPawnTagBefore = (
  tokens: PawnToken[],
  nameIndex: number
): string | undefined => {
  if (
    isPunctuation(tokens[nameIndex - 1], ":") &&
    tokens[nameIndex - 2]?.kind === "identifier"
  ) {
    return tokens[nameIndex - 2].value;
  }
  return undefined;
};

const findDeclaredName = (
  tokens: PawnToken[],
  start: number,
  end: number
): { token: PawnToken; isArray: boolean; tag?: string } | undefined => {
  let limit = end;
  for (let index = start; index < end; index++) {
    if (isPunctuation(tokens[index], "=")) {
      limit = index;
      break;
    }
  }

  for (let index = start; index < limit; index++) {
    if (isPunctuation(tokens[index], "[")) {
      limit = index;
      break;
    }
  }

  let name: PawnToken | undefined;
  let nameIndex = -1;
  for (let index = start; index < limit; index++) {
    const token = tokens[index];
    if (token.kind !== "identifier" || keywords.has(token.value.toLowerCase())) continue;
    if (isPunctuation(tokens[index + 1], ":")) continue;
    name = token;
    nameIndex = index;
  }

  if (!name) return undefined;

  const isArray = isPunctuation(tokens[limit], "[");
  return { token: name, isArray, tag: getPawnTagBefore(tokens, nameIndex) };
};

const getLeadingMacroDocumentation = (
  text: string,
  lineStart: number
): string | undefined => {
  // Inspect only preceding comment lines. Splitting the complete file prefix
  // for every #define caused quadratic work in macro-heavy Pawn files.
  const previousLine = (end: number): { start: number; end: number } | undefined => {
    if (end <= 0) return undefined;
    let lineEnd = end;
    if (text.charCodeAt(lineEnd - 1) === 10) lineEnd--;
    if (lineEnd > 0 && text.charCodeAt(lineEnd - 1) === 13) lineEnd--;
    return {
      start: text.lastIndexOf("\n", lineEnd - 1) + 1,
      end: lineEnd,
    };
  };
  const trimmedBounds = (line: { start: number; end: number }) => {
    let start = line.start;
    let end = line.end;
    while (start < end && /\s/.test(text[start])) start++;
    while (end > start && /\s/.test(text[end - 1])) end--;
    return { start, end };
  };

  let line = previousLine(lineStart);
  let trimmed = line ? trimmedBounds(line) : undefined;
  while (line && trimmed && trimmed.start === trimmed.end) {
    line = previousLine(line.start);
    trimmed = line ? trimmedBounds(line) : undefined;
  }
  if (!line || !trimmed) return undefined;

  const lastLine = text.slice(trimmed.start, trimmed.end);
  if (lastLine.endsWith("*/")) {
    const closingLineEnd = line.end;
    let openingLine: { start: number; end: number } | undefined = line;
    while (
      openingLine &&
      !text.slice(openingLine.start, openingLine.end).includes("/*")
    ) {
      openingLine = previousLine(openingLine.start);
    }
    if (!openingLine) return undefined;

    return text.slice(openingLine.start, closingLineEnd)
      .replace(/^\s*\/\*\*?/, "")
      .replace(/\*\/\s*$/, "")
      .split("\n")
      .map((commentLine) => commentLine.replace(/^\s*\* ?/, "").trimEnd())
      .join("\n")
      .trim() || undefined;
  }

  if (lastLine.startsWith("//")) {
    const comments: string[] = [];
    while (line && trimmed && text.slice(trimmed.start, trimmed.end).startsWith("//")) {
      comments.push(text.slice(line.start, line.end).replace(/^\s*\/\/!? ?/, ""));
      line = previousLine(line.start);
      trimmed = line ? trimmedBounds(line) : undefined;
    }
    return comments.reverse().join("\n").trim() || undefined;
  }

  return undefined;
};

/**
 * Parse Pawn #define directives. Pawn macro arguments are positional
 * placeholders (%1..%9 and %0) embedded in the match pattern, not named
 * C-style parameters. A backslash at end of a directive joins the next line.
 */
const extractPawnMacroSymbols = (
  text: string,
  tokens: PawnToken[]
): PawnSymbol[] => {
  const symbols: PawnSymbol[] = [];
  const nonCodeTokens = tokens.filter((token) =>
    token.kind === "comment" || token.kind === "string"
  );
  let nonCodeIndex = 0;
  let lineStart = 0;

  const isInsideNonCode = (offset: number): boolean => {
    while (
      nonCodeIndex < nonCodeTokens.length &&
      nonCodeTokens[nonCodeIndex].end <= offset
    ) {
      nonCodeIndex++;
    }
    const token = nonCodeTokens[nonCodeIndex];
    return !!token && token.start <= offset && offset < token.end;
  };

  while (lineStart <= text.length) {
    const firstLineEnd = text.indexOf("\n", lineStart);
    const currentLineEnd = firstLineEnd === -1 ? text.length : firstLineEnd;
    const firstLine = text.slice(lineStart, currentLineEnd).replace(/\r$/, "");
    const directiveOffset = firstLine.search(/\S/);

    if (
      directiveOffset !== -1 &&
      /^\s*#\s*define\b/.test(firstLine) &&
      !isInsideNonCode(lineStart + directiveOffset)
    ) {
      let logicalLine = firstLine;
      let finalLineEnd = currentLineEnd;

      while (/\\\s*$/.test(logicalLine) && finalLineEnd < text.length) {
        logicalLine = logicalLine.replace(/\\\s*$/, "");
        const nextLineStart = finalLineEnd + 1;
        const nextLineEndIndex = text.indexOf("\n", nextLineStart);
        const nextLineEnd = nextLineEndIndex === -1
          ? text.length
          : nextLineEndIndex;
        const nextLine = text.slice(nextLineStart, nextLineEnd).replace(/\r$/, "");
        logicalLine += nextLine.replace(/^\s+/, "");
        finalLineEnd = nextLineEnd;
      }

      const match = /^\s*#\s*define\s+([A-Za-z_@][A-Za-z0-9_@]*)/.exec(logicalLine);
      if (match) {
        const name = match[1];
        const relativeNameStart = match[0].lastIndexOf(name);
        const start = lineStart + relativeNameStart;
        const tail = logicalLine.slice(relativeNameStart + name.length);

        let macroPattern = "";
        let macroReplacement = tail.trim();
        // Pawn requires the macro matching pattern to be adjacent to its name.
        if (tail && !/^\s/.test(tail)) {
          const whitespace = tail.search(/\s/);
          if (whitespace === -1) {
            macroPattern = tail;
            macroReplacement = "";
          } else {
            macroPattern = tail.slice(0, whitespace);
            macroReplacement = tail.slice(whitespace).trim();
          }
        }

        const macroParameters = Array.from(new Set(
          macroPattern.match(/%[0-9]/g) || []
        ));
        const displayPattern = macroPattern.replace(/,/g, ", ");
        const signature = name + displayPattern;
        const documentation = getLeadingMacroDocumentation(text, lineStart);

        addSymbol(symbols, {
          name,
          kind: "macro",
          start,
          end: start + name.length,
          scopeStart: 0,
          scopeEnd: text.length,
          detail: macroPattern ? signature : undefined,
          macroParameters,
          macroPattern,
          macroReplacement: macroReplacement || undefined,
          documentation,
        });
      }

      lineStart = finalLineEnd >= text.length ? text.length + 1 : finalLineEnd + 1;
    } else {
      lineStart = currentLineEnd >= text.length ? text.length + 1 : currentLineEnd + 1;
    }
  }

  return symbols;
};

export const analyzePawn = (
  text: string,
  pretokenizedTokens?: PawnToken[],
  profiler?: PawnAnalysisProfiler
): PawnAnalysis => {
  const tokens = pretokenizedTokens || tokenizePawn(text);
  const symbols: PawnSymbol[] = [];
  const finishPhase = (name: string, startedAt: number | undefined) => {
    if (startedAt !== undefined) profiler?.end(name, startedAt);
  };
  profiler?.count("tokens", tokens.length);
  const functions: FunctionRegion[] = [];
  const pendingInitializers: Array<{
    symbol: PawnSymbol;
    startTokenIndex: number;
    endTokenIndex: number;
  }> = [];
  const bracePairs = new Map<number, number>();
  const braceStack: number[] = [];
  const braceDepths: number[] = [];
  const parenthesisPairs = new Map<number, number>();
  const parenthesisStack: number[] = [];
  let braceDepth = 0;
  const structurePassStarted = profiler?.start();

  tokens.forEach((token, index) => {
    if (isPunctuation(token, "}")) braceDepth = Math.max(0, braceDepth - 1);
    braceDepths[index] = braceDepth;

    if (isPunctuation(token, ")")) {
      const open = parenthesisStack.pop();
      if (open !== undefined) parenthesisPairs.set(open, index);
    }
    if (isPunctuation(token, "(")) parenthesisStack.push(index);

    if (isPunctuation(token, "{")) {
      braceStack.push(index);
      braceDepth++;
    } else if (isPunctuation(token, "}")) {
      const open = braceStack.pop();
      if (open !== undefined) bracePairs.set(open, index);
    }
  });
  finishPhase("structurePass", structurePassStarted);

  // Precompute the innermost matched block for each token in one linear pass.
  // Variable declarations can then resolve lexical scopes in O(1), instead of
  // filtering and sorting every brace pair for every local variable.
  const scopePassStarted = profiler?.start();
  const closeBraceToOpen = new Map<number, number>();
  bracePairs.forEach((close, open) => closeBraceToOpen.set(close, open));
  const matchedBraceStack: number[] = [];
  const innermostBlockByToken: number[] = [];
  tokens.forEach((token, index) => {
    const closingOpen = closeBraceToOpen.get(index);
    if (closingOpen !== undefined) {
      while (
        matchedBraceStack.length > 0 &&
        matchedBraceStack[matchedBraceStack.length - 1] !== closingOpen
      ) {
        matchedBraceStack.pop();
      }
      if (matchedBraceStack[matchedBraceStack.length - 1] === closingOpen) {
        matchedBraceStack.pop();
      }
    }

    innermostBlockByToken[index] =
      matchedBraceStack[matchedBraceStack.length - 1] ?? -1;

    if (isPunctuation(token, "{") && bracePairs.has(index)) {
      matchedBraceStack.push(index);
    }
  });
  finishPhase("scopePass", scopePassStarted);

  const functionModifierTokenIndexes = new Set<number>();
  const functionPassStarted = profiler?.start();

  // Pawn functions are declared at file scope. This prevents ordinary calls
  // inside function bodies from being mistaken for declarations.
  for (let index = 0; index < tokens.length - 1; index++) {
    const nameToken = tokens[index];
    if (braceDepths[index] !== 0) continue;
    if (nameToken.kind !== "identifier" || keywords.has(nameToken.value.toLowerCase())) continue;
    if (!isPunctuation(tokens[index + 1], "(")) continue;

    const closeParen = parenthesisPairs.get(index + 1) ?? -1;
    if (closeParen === -1 || !looksLikeFunctionDeclaration(text, tokens, index, closeParen)) continue;

    // Remember static modifiers for this declaration so the variable pass
    // does not scan the growing symbol list for every static token.
    const declarationLineStart =
      text.lastIndexOf("\n", Math.max(0, nameToken.start - 1)) + 1;
    for (
      let prefixIndex = index - 1;
      prefixIndex >= 0 && tokens[prefixIndex].start >= declarationLineStart;
      prefixIndex--
    ) {
      if (
        tokens[prefixIndex].kind === "identifier" &&
        tokens[prefixIndex].value.toLowerCase() === "static"
      ) {
        functionModifierTokenIndexes.add(prefixIndex);
      }
    }

    let next = closeParen + 1;
    if (isPunctuation(tokens[next], ":")) next += 2;

    const parameterSegments = splitTopLevel(tokens, index + 2, closeParen, ",");
    const parsedParameters = parameterSegments.map(([paramStart, paramEnd]) => {
      const declared = findDeclaredName(tokens, paramStart, paramEnd);
      return {
        paramStart,
        paramEnd,
        declared,
        detail: paramStart < paramEnd
          ? text.slice(tokens[paramStart].start, tokens[paramEnd - 1].end)
          : "",
      };
    }).filter((parameter) => parameter.detail.length > 0);
    const parameterMetadata: PawnParameter[] = parsedParameters.map((parameter) => ({
      name: parameter.declared?.token.value,
      tag: parameter.declared?.tag,
      isArray: parameter.declared?.isArray,
      detail: parameter.detail,
    }));

    addSymbol(symbols, {
      name: nameToken.value,
      kind: "function",
      start: nameToken.start,
      end: nameToken.end,
      scopeStart: 0,
      scopeEnd: text.length,
      tag: getPawnTagBefore(tokens, index),
      parameters: parameterMetadata,
      detail: text.slice(nameToken.start, tokens[closeParen].end).trim(),
    });

    // Forward/native declarations have no local scope, but their parameter
    // metadata remains attached to the function symbol for Signature Help.
    if (!isPunctuation(tokens[next], "{")) continue;

    const closeBrace = bracePairs.get(next);
    if (closeBrace === undefined) continue;

    const scopeStart = tokens[next].end;
    const scopeEnd = tokens[closeBrace].start;

    functions.push({
      name: nameToken.value,
      start: scopeStart,
      end: scopeEnd,
      openToken: next,
      closeToken: closeBrace,
    });

    parsedParameters.forEach(({ paramStart, paramEnd, declared, detail }) => {
      if (!declared) return;

      addSymbol(symbols, {
        name: declared.token.value,
        kind: "parameter",
        start: declared.token.start,
        end: declared.token.end,
        scopeStart,
        scopeEnd,
        isArray: declared.isArray,
        tag: declared.tag,
        detail,
      });
    });
  }
  finishPhase("functionPass", functionPassStarted);
  profiler?.count("functionRegions", functions.length);

  // Register enum names and their members.
  const enumPassStarted = profiler?.start();
  for (let index = 0; index < tokens.length; index++) {
    if (tokens[index].value.toLowerCase() !== "enum") continue;

    let nameIndex = index + 1;
    let enumName: PawnToken | undefined;
    if (
      tokens[nameIndex]?.kind === "identifier" &&
      (isPunctuation(tokens[nameIndex + 1], "{") ||
        isPunctuation(tokens[nameIndex + 1], ":"))
    ) {
      enumName = tokens[nameIndex];
      nameIndex++;
    }
    while (nameIndex < tokens.length && !isPunctuation(tokens[nameIndex], "{") &&
      tokens[nameIndex].kind !== "comment") nameIndex++;
    if (!isPunctuation(tokens[nameIndex], "{")) continue;

    const close = bracePairs.get(nameIndex);
    if (close === undefined) continue;

    if (enumName) {
      addSymbol(symbols, {
        name: enumName.value,
        kind: "enum",
        start: enumName.start,
        end: enumName.end,
        scopeStart: 0,
        scopeEnd: text.length,
      });
      addSymbol(symbols, {
        name: enumName.value,
        kind: "type",
        start: enumName.start,
        end: enumName.end,
        scopeStart: 0,
        scopeEnd: text.length,
      });
    }

    const members = splitTopLevel(tokens, nameIndex + 1, close, ",");
    members.forEach(([memberStart, memberEnd]) => {
      const declared = findDeclaredName(tokens, memberStart, memberEnd);
      if (!declared) return;

      let value: string | undefined;
      for (let valueIndex = memberStart; valueIndex < memberEnd; valueIndex++) {
        if (!isPunctuation(tokens[valueIndex], "=")) continue;

        let numberIndex = valueIndex + 1;
        let sign = "";
        if (
          tokens[numberIndex]?.kind === "punctuation" &&
          (tokens[numberIndex].value === "-" || tokens[numberIndex].value === "+")
        ) {
          sign = tokens[numberIndex].value;
          numberIndex++;
        }

        const valueToken = tokens[numberIndex];
        if (
          valueToken?.kind === "number" &&
          /^(?:0[xX][0-9a-fA-F]+|[0-9]+)$/.test(valueToken.value)
        ) {
          value = sign + valueToken.value;
        }
        break;
      }

      addSymbol(symbols, {
        name: declared.token.value,
        kind: "enumMember",
        start: declared.token.start,
        end: declared.token.end,
        scopeStart: 0,
        scopeEnd: text.length,
        isArray: declared.isArray,
        tag: declared.tag,
        detail: enumName ? enumName.value : "enum",
        value,
      });
    });
    index = close;
  }
  finishPhase("enumPass", enumPassStarted);

  // Register Pawn #define macros, including positional parameters and patterns.
  const macroPassStarted = profiler?.start();
  const macroSymbols = extractPawnMacroSymbols(text, tokens);
  macroSymbols.forEach((symbol) => addSymbol(symbols, symbol));
  finishPhase("macroPass", macroPassStarted);
  profiler?.count("macroDeclarations", macroSymbols.length);

  // Function regions are discovered in source order. Advance one cursor while
  // scanning declarations instead of filtering and sorting all functions per
  // variable declaration.
  let functionRegionIndex = 0;
  const variablePassStarted = profiler?.start();

  // Discover new/static variable declarations and distinguish globals from locals.
  for (let index = 0; index < tokens.length; index++) {
    while (
      functionRegionIndex < functions.length &&
      index >= functions[functionRegionIndex].closeToken
    ) {
      functionRegionIndex++;
    }
    const keyword = tokens[index].value.toLowerCase();
    if (keyword !== "new" && keyword !== "static") continue;
    if (tokens[index].kind !== "identifier") continue;

    // "static" can also be a function modifier. Its token index was recorded
    // while function declarations were discovered.
    if (keyword === "static" && functionModifierTokenIndexes.has(index)) continue;

    const candidateRegion = functions[functionRegionIndex];
    const functionRegion = candidateRegion &&
      tokens[index].start >= candidateRegion.start &&
      tokens[index].start <= candidateRegion.end
      ? candidateRegion
      : undefined;

    let statementEnd = index + 1;
    let round = 0;
    let square = 0;
    let curly = 0;
    for (; statementEnd < tokens.length; statementEnd++) {
      const token = tokens[statementEnd];
      if (isPunctuation(token, "(")) round++;
      else if (isPunctuation(token, ")")) round--;
      else if (isPunctuation(token, "[")) square++;
      else if (isPunctuation(token, "]")) square--;
      else if (isPunctuation(token, "{")) curly++;
      else if (isPunctuation(token, "}")) {
        if (curly === 0) break;
        curly--;
      } else if (
        isPunctuation(token, ";") &&
        round === 0 && square === 0 && curly === 0
      ) {
        break;
      }
    }
    if (!isPunctuation(tokens[statementEnd], ";")) continue;

    let scopeStart = functionRegion ? functionRegion.start : 0;
    let scopeEnd = functionRegion ? functionRegion.end : text.length;

    if (functionRegion) {
      const innermostOpen = innermostBlockByToken[index];
      const innermostClose = innermostOpen >= functionRegion.openToken
        ? bracePairs.get(innermostOpen)
        : undefined;

      if (
        innermostClose !== undefined &&
        innermostClose <= functionRegion.closeToken
      ) {
        scopeStart = tokens[innermostOpen].end;
        scopeEnd = tokens[innermostClose].start;
      }
    }

    const declarations = splitTopLevel(tokens, index + 1, statementEnd, ",");
    declarations.forEach(([declStart, declEnd]) => {
      if (declStart >= declEnd) return;
      const declared = findDeclaredName(tokens, declStart, declEnd);
      if (!declared) return;

      let equalsIndex = -1;
      for (let tokenIndex = declStart; tokenIndex < declEnd; tokenIndex++) {
        if (isPunctuation(tokens[tokenIndex], "=")) {
          equalsIndex = tokenIndex;
          break;
        }
      }
      const hasInitializer = equalsIndex >= 0 && equalsIndex + 1 < declEnd;
      const variableSymbol: PawnSymbol = {
        name: declared.token.value,
        kind: functionRegion ? "local" : "global",
        start: declared.token.start,
        end: declared.token.end,
        scopeStart,
        scopeEnd,
        isArray: declared.isArray,
        tag: declared.tag,
        detail: text.slice(tokens[declStart].start, tokens[declEnd - 1].end),
      };
      addSymbol(symbols, variableSymbol);
      if (!declared.tag && hasInitializer) {
        pendingInitializers.push({
          symbol: variableSymbol,
          startTokenIndex: equalsIndex + 1,
          endTokenIndex: declEnd,
        });
      }
    });

    index = statementEnd;
  }
  finishPhase("variablePass", variablePassStarted);
  profiler?.count(
    "variableDeclarations",
    symbols.filter((symbol) => symbol.kind === "global" || symbol.kind === "local").length
  );
  profiler?.count("pendingInitializers", pendingInitializers.length);

  // Index symbols once; inference runs repeatedly but lookups stay O(1) by name.
  const symbolIndexStarted = profiler?.start();
  const symbolIndex = buildPawnSymbolIndex(symbols);
  finishPhase("symbolIndex", symbolIndexStarted);
  const inferencePassStarted = profiler?.start();

  // A small fixed number of passes supports direct and short chained inference
  // without allowing long dependency chains to turn analysis quadratic.
  const inferencePassLimit = 3;
  let inferencePasses = 0;
  for (let pass = 0; pass < inferencePassLimit; pass++) {
    inferencePasses++;
    let changed = false;

    pendingInitializers.forEach(({ symbol, startTokenIndex, endTokenIndex }) => {
      if (symbol.tag || symbol.inferredTag) return;
      const inferred = inferPawnTokenRangeTag(
        tokens,
        startTokenIndex,
        endTokenIndex,
        symbols,
        symbol.start,
        symbolIndex
      );
      if (inferred) {
        symbol.inferredTag = inferred;
        changed = true;
      }
    });

    functions.forEach((region) => {
      const functionSymbol = symbolIndex.get(region.name.toLowerCase())?.find((symbol) =>
        symbol.kind === "function" && symbol.start < region.start
      );
      if (!functionSymbol || functionSymbol.tag || functionSymbol.inferredTag) return;

      const returnExpressions: Array<{
        startTokenIndex: number;
        endTokenIndex: number;
        offset: number;
      }> = [];
      // Scan only this function body rather than rescanning every token for
      // every function in the file.
      for (let index = region.openToken + 1; index < region.closeToken; index++) {
        const token = tokens[index];
        if (
          token.kind !== "identifier" ||
          token.value.toLowerCase() !== "return"
        ) continue;

        let end = index + 1;
        while (
          end < tokens.length &&
          tokens[end].start < region.end &&
          !isPunctuation(tokens[end], ";") &&
          !isPunctuation(tokens[end], "}")
        ) end++;
        if (end > index + 1) {
          returnExpressions.push({
            startTokenIndex: index + 1,
            endTokenIndex: end,
            offset: token.start,
          });
        }
      }

      if (returnExpressions.length === 0) return;
      const inferred = returnExpressions.map(({
        startTokenIndex,
        endTokenIndex,
        offset,
      }) => inferPawnTokenRangeTag(
        tokens,
        startTokenIndex,
        endTokenIndex,
        symbols,
        offset,
        symbolIndex
      ));
      const firstTag = inferred[0];
      if (firstTag && inferred.every((tag) => tag === firstTag)) {
        functionSymbol.inferredTag = firstTag;
        changed = true;
      }
    });

    if (!changed) break;
  }
  finishPhase("tagInference", inferencePassStarted);
  profiler?.count("inferencePasses", inferencePasses);
  profiler?.count("symbols", symbols.length);

  return {
    text,
    tokens,
    symbols,
    symbolsByName: buildPawnSymbolLookup(symbols),
  };
};

type PawnSymbolIndex = ReadonlyMap<string, readonly PawnSymbol[]>;

const buildPawnSymbolLookup = (
  symbols: readonly PawnSymbol[]
): ReadonlyMap<string, readonly PawnSymbol[]> => {
  const index = new Map<string, PawnSymbol[]>();
  for (const symbol of symbols) {
    const matches = index.get(symbol.name);
    if (matches) matches.push(symbol);
    else index.set(symbol.name, [symbol]);
  }
  return index;
};

/** Binary-search the sorted token stream for the token containing an offset. */
export const findPawnTokenAtOffset = (
  tokens: readonly PawnToken[],
  offset: number
): { token: PawnToken; index: number } | undefined => {
  let low = 0;
  let high = tokens.length - 1;

  while (low <= high) {
    const middle = (low + high) >>> 1;
    const token = tokens[middle];

    if (offset < token.start) {
      high = middle - 1;
    } else if (offset > token.end) {
      low = middle + 1;
    } else {
      return { token, index: middle };
    }
  }

  return undefined;
};

/** Return the next non-comment token without rescanning the file. */
const findNextSignificantToken = (
  tokens: readonly PawnToken[],
  startIndex: number
): PawnToken | undefined => {
  for (let index = startIndex; index < tokens.length; index++) {
    if (tokens[index].kind !== "comment") return tokens[index];
  }
  return undefined;
};

const getSymbolsNamed = (
  analysis: PawnAnalysis,
  name: string
): readonly PawnSymbol[] => analysis.symbolsByName?.get(name) ||
  analysis.symbols.filter((symbol) => symbol.name === name);

const buildPawnSymbolIndex = (symbols: readonly PawnSymbol[]): PawnSymbolIndex => {
  const index = new Map<string, PawnSymbol[]>();
  symbols.forEach((symbol) => {
    const key = symbol.name.toLowerCase();
    const matches = index.get(key);
    if (matches) matches.push(symbol);
    else index.set(key, [symbol]);
  });
  return index;
};

/**
 * Infer tags only when the expression provides a clear answer. This is a
 * lightweight IntelliSense aid, not a replacement for Pawn compiler checks.
 * Pass a prebuilt symbol index from analyzePawn to avoid rescanning all symbols.
 */
const inferPawnExpressionTokens = (
  initialTokens: PawnToken[],
  symbols: readonly PawnSymbol[],
  offset: number,
  symbolIndex: PawnSymbolIndex
): string | undefined => {
  let tokens = initialTokens;
  if (tokens.length === 0) return undefined;

  // Remove redundant outer parentheses by slicing the already-tokenized
  // expression. Re-lexing the shorter source for every nested pair is wasteful.
  while (tokens[0]?.value === "(" && tokens[tokens.length - 1]?.value === ")") {
    let depth = 0;
    let closesAtEnd = false;
    for (let index = 0; index < tokens.length; index++) {
      if (tokens[index].value === "(") depth++;
      else if (tokens[index].value === ")") {
        depth--;
        if (depth === 0) {
          closesAtEnd = index === tokens.length - 1;
          break;
        }
      }
    }
    if (!closesAtEnd) break;
    tokens = tokens.slice(1, -1);
  }

  if (tokens.length === 0) return undefined;

  if (tokens.length === 1) {
    const token = tokens[0];
    if (token.kind === "number" && /[.eE]/.test(token.value)) return "Float";
    if (token.kind === "identifier" && /^(?:true|false)$/i.test(token.value)) return "bool";
    if (token.kind === "identifier") {
      const candidates = symbolIndex.get(token.value.toLowerCase()) || [];
      let visible: PawnSymbol | undefined;
      for (const candidate of candidates) {
        if (
          !["local", "parameter", "global", "enumMember"].includes(candidate.kind) ||
          candidate.start > offset ||
          offset < candidate.scopeStart ||
          offset > candidate.scopeEnd ||
          (visible && candidate.start <= visible.start)
        ) continue;
        visible = candidate;
      }
      return visible?.tag || visible?.inferredTag;
    }
    return undefined;
  }

  // Explicit tag cast, e.g. Float:(value).
  if (tokens[0].kind === "identifier" && isPunctuation(tokens[1], ":")) {
    return tokens[0].value;
  }

  // Function or macro invocation.
  if (tokens[0].kind === "identifier" && isPunctuation(tokens[1], "(")) {
    const close = findMatching(tokens, 1, "(", ")");
    if (close === tokens.length - 1) {
      const callable = (symbolIndex.get(tokens[0].value.toLowerCase()) || []).find((candidate) =>
        candidate.kind === "function" || candidate.kind === "macro"
      );
      if (callable) return callable.tag || callable.inferredTag;
    }
  }

  // Array element access preserves the array's tag.
  if (tokens[0].kind === "identifier" && isPunctuation(tokens[1], "[")) {
    const candidates = symbolIndex.get(tokens[0].value.toLowerCase()) || [];
    let array: PawnSymbol | undefined;
    for (const candidate of candidates) {
      if (
        !["local", "parameter", "global"].includes(candidate.kind) ||
        candidate.start > offset ||
        offset < candidate.scopeStart ||
        offset > candidate.scopeEnd ||
        (array && candidate.start <= array.start)
      ) continue;
      array = candidate;
    }
    if (array) return array.tag || array.inferredTag;
  }

  const compact = tokens.map((token) => token.value).join("");
  const logicalOperator = tokens.some((token, index) =>
    (token.value === "&" && tokens[index + 1]?.value === "&") ||
    (token.value === "|" && tokens[index + 1]?.value === "|")
  );
  if (
    /(?:==|!=|<=|>=|<|>)/.test(compact) ||
    logicalOperator ||
    tokens.some((token) => token.kind === "identifier" &&
      /^(?:and|or|not)$/i.test(token.value))
  ) return "bool";

  // Float arithmetic is tagged Float when it contains a Float operand.
  if (tokens.some((token) =>
    token.kind === "number" && /[.eE]/.test(token.value)
  )) return "Float";
  const referencedNames = new Set(tokens
    .filter((token) => token.kind === "identifier")
    .map((token) => token.value.toLowerCase()));
  for (const name of referencedNames) {
    if ((symbolIndex.get(name) || []).some((symbol) =>
      (symbol.tag || symbol.inferredTag) === "Float"
    )) return "Float";
  }

  return undefined;
};

const inferPawnTokenRangeTag = (
  sourceTokens: PawnToken[],
  startTokenIndex: number,
  endTokenIndex: number,
  symbols: readonly PawnSymbol[],
  offset: number,
  symbolIndex: PawnSymbolIndex
): string | undefined => {
  const expressionTokens = sourceTokens
    .slice(startTokenIndex, endTokenIndex)
    .filter((token) => token.kind !== "comment");
  return inferPawnExpressionTokens(expressionTokens, symbols, offset, symbolIndex);
};

/**
 * Infer tags only when the expression provides a clear answer. This is a
 * lightweight IntelliSense aid, not a replacement for Pawn compiler checks.
 * Pass a prebuilt symbol index from analyzePawn to avoid rescanning all symbols.
 */
export const inferPawnExpressionTag = (
  expression: string,
  symbols: readonly PawnSymbol[],
  offset = Number.MAX_SAFE_INTEGER,
  symbolIndex: PawnSymbolIndex = buildPawnSymbolIndex(symbols)
): string | undefined => {
  const tokens = tokenizePawn(expression)
    .filter((token) => token.kind !== "comment");
  return inferPawnExpressionTokens(tokens, symbols, offset, symbolIndex);
};

export const resolvePawnSymbol = (
  analysis: PawnAnalysis,
  uri: string,
  offset: number,
  workspace: PawnAnalysis[]
): PawnSymbol | undefined => {
  const tokenMatch = findPawnTokenAtOffset(analysis.tokens, offset);
  const currentToken = tokenMatch?.token;
  if (!currentToken || currentToken.kind !== "identifier") return undefined;

  const name = currentToken.value;
  const localCandidates = getSymbolsNamed(analysis, name);
  let visibleLocal: PawnSymbol | undefined;

  // Pick the innermost/latest visible declaration in one pass. Avoid allocating,
  // filtering and sorting a temporary array on every ALT+Click request.
  for (const symbol of localCandidates) {
    if (
      (symbol.kind !== "local" && symbol.kind !== "parameter") ||
      offset < symbol.scopeStart ||
      offset > symbol.scopeEnd ||
      symbol.start > offset
    ) continue;

    if (!visibleLocal || symbol.start > visibleLocal.start) {
      visibleLocal = symbol;
    }
  }
  if (visibleLocal) return visibleLocal;

  const declaration = localCandidates.find((symbol) =>
    symbol.start <= offset && offset <= symbol.end
  );
  if (declaration) return declaration;

  const nextToken = findNextSignificantToken(
    analysis.tokens,
    tokenMatch.index + 1
  );
  if (nextToken?.value === ":") {
    for (const candidate of workspace) {
      const typeSymbol = getSymbolsNamed(candidate, name).find(
        (symbol) => symbol.kind === "type"
      );
      if (typeSymbol) return typeSymbol;
    }
  }

  const expectedFunction = nextToken?.value === "(";
  const globalKinds: PawnSymbolKind[] = expectedFunction
    ? ["function", "macro"]
    : ["macro", "global", "enumMember"];

  const localGlobal = localCandidates.find((symbol) =>
    globalKinds.includes(symbol.kind)
  );
  if (localGlobal) return localGlobal;

  for (const candidate of workspace) {
    const found = getSymbolsNamed(candidate, name).find((symbol) =>
      globalKinds.includes(symbol.kind)
    );
    if (found) return found;
  }

  return undefined;
};

export const getBoundOccurrences = (
  target: PawnSymbol,
  targetUri: string,
  workspace: Array<{ uri: string; analysis: PawnAnalysis }>
): Array<{ uri: string; token: PawnToken }> => {
  const occurrences: Array<{ uri: string; token: PawnToken }> = [];
  const localSymbol = target.kind === "local" || target.kind === "parameter";

  workspace.forEach(({ uri, analysis }) => {
    if (localSymbol && uri !== targetUri) return;

    analysis.tokens.forEach((token) => {
      if (token.kind !== "identifier" || token.value !== target.name) return;

      if (localSymbol) {
        const isDeclaration = token.start === target.start;
        if (!isDeclaration && (
          token.start < target.scopeStart ||
          token.start > target.scopeEnd ||
          token.start < target.start
        )) return;

        const shadowing = analysis.symbols
          .filter((symbol) =>
            (symbol.kind === "local" || symbol.kind === "parameter") &&
            symbol.name === target.name &&
            token.start >= symbol.scopeStart &&
            token.start <= symbol.scopeEnd &&
            symbol.start <= token.start
          )
          .sort((a, b) => b.start - a.start)[0];

        if (shadowing && shadowing.start !== target.start) return;
      } else {
        const shadowing = analysis.symbols.some((symbol) =>
          (symbol.kind === "local" || symbol.kind === "parameter") &&
          symbol.name === target.name &&
          token.start >= symbol.scopeStart &&
          token.start <= symbol.scopeEnd &&
          symbol.start <= token.start
        );
        if (shadowing) return;
      }

      occurrences.push({ uri, token });
    });
  });

  return occurrences;
};
