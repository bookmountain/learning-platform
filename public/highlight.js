// Small regex highlighter for the Files panel. It tokenizes the whole file once so
// block comments and multi-line strings keep their colour across lines.

const maxHighlightLength = 400_000;

const words = (list) => new Set(list.split(/\s+/).filter(Boolean));

const cFamilyLiterals = words("true false null nullptr NULL undefined nil None this self super");

const keywordSets = {
  js: words(`
    async await break case catch class const continue debugger default delete do else export extends
    finally for from function get if import in instanceof let new of return set static switch throw try
    typeof var void while with yield as implements interface enum type declare namespace private public
    protected readonly abstract keyof satisfies`),
  java: words(`
    abstract assert boolean break byte case catch char class const continue default do double else enum
    extends final finally float for goto if implements import instanceof int interface long native new
    package private protected public return short static strictfp switch synchronized throw throws
    transient try var void volatile while record sealed permits yield`),
  cs: words(`
    abstract as async await base bool break byte case catch char checked class const continue decimal
    default delegate do double else enum event explicit extern finally fixed float for foreach get goto if
    implicit in init int interface internal is lock long namespace new object operator out override params
    private protected public readonly record ref return sbyte sealed set short sizeof stackalloc static
    string struct switch throw try typeof uint ulong unchecked unsafe ushort using var virtual void
    volatile when where while yield dynamic value`),
  cpp: words(`
    alignas alignof auto bool break case catch char class const constexpr const_cast continue decltype
    default delete do double dynamic_cast else enum explicit export extern float for friend goto if inline
    int long mutable namespace new noexcept operator private protected public register reinterpret_cast
    return short signed sizeof static static_assert static_cast struct switch template thread_local throw
    try typedef typeid typename union unsigned using virtual void volatile while size_t`),
  go: words(`
    break case chan const continue default defer else fallthrough for func go goto if import interface map
    package range return select struct switch type var int int8 int16 int32 int64 uint uint8 uint16 uint32
    uint64 float32 float64 string bool byte rune error any make len cap append`),
  rust: words(`
    as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move
    mut pub ref return Self static struct super trait type unsafe use where while i8 i16 i32 i64 i128 isize
    u8 u16 u32 u64 u128 usize f32 f64 bool char str String Vec Option Some Result Ok Err`),
  kotlin: words(`
    as break class continue do else for fun if in interface is object package return super throw try
    typealias val var when while by catch constructor finally get import init set data sealed override
    open private protected public internal companion lateinit suspend`),
  swift: words(`
    associatedtype class deinit enum extension func import init inout internal let operator private
    protocol public static struct subscript typealias var break case continue default defer do else
    fallthrough for guard if in repeat return switch where while as catch is rethrows throw throws try
    mutating override`),
  php: words(`
    abstract and array as break callable case catch class clone const continue declare default do echo
    else elseif empty enddeclare endfor endforeach endif endswitch endwhile extends final finally fn for
    foreach function global goto if implements include instanceof interface isset list match namespace new
    or print private protected public require return static switch throw trait try unset use var while`),
  dart: words(`
    abstract as assert async await break case catch class const continue default do dynamic else enum
    export extends extension factory final finally for get if implements import in is late library mixin
    new on operator part required rethrow return set static super switch sync throw try typedef var void
    while with yield int double String bool List Map`),
  python: words(`
    and as assert async await break class continue def del elif else except finally for from global if
    import in is lambda nonlocal not or pass raise return try while with yield match case print len range
    int str float list dict set tuple bool`),
  ruby: words(`
    alias and begin break case class def defined do else elsif end ensure for if in module next not or redo
    rescue retry return then undef unless until when while yield require attr_accessor puts`),
  sql: words(`
    select from where and or not insert into values update set delete create table drop alter add column
    primary key foreign references index view join inner left right outer full cross on as group by order
    having limit offset distinct union all case when then else end is null like in between exists default
    unique check constraint with returning asc desc begin commit rollback transaction int integer varchar
    char text boolean date timestamp serial bigint decimal numeric float real count sum avg min max
    coalesce cast if procedure function trigger database schema grant revoke truncate`),
  shell: words(`
    if then else elif fi case esac for while until do done in function return exit export local readonly
    echo cd source set unset shift break continue`),
};

const cBlock = String.raw`\/\*[\s\S]*?(?:\*\/|$(?![\s\S]))`;
const lineSlash = String.raw`\/\/[^\n]*`;
const lineHash = String.raw`#[^\n]*`;
const lineDash = String.raw`--[^\n]*`;
const dq = String.raw`"(?:[^"\\\n]|\\.)*"?`;
const sq = String.raw`'(?:[^'\\\n]|\\.)*'?`;
const bq = String.raw`\x60(?:[^\x60\\]|\\[\s\S])*\x60?`;
const number = String.raw`\b(?:0[xX][\da-fA-F_]+|0[bB][01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)[a-zA-Z]*\b`;
const ident = String.raw`[A-Za-z_$][\w$]*`;

const cLike = (keywords, extra = []) => ({
  keywords,
  rules: [
    ["comment", cBlock],
    ["comment", lineSlash],
    ...extra,
    ["string", dq],
    ["string", sq],
    ["number", number],
  ],
  types: true,
});

const languages = {
  js: cLike(keywordSets.js, [["string", bq]]),
  java: cLike(keywordSets.java, [["meta", String.raw`@[A-Za-z_][\w.]*`]]),
  cs: cLike(keywordSets.cs, [
    ["string", String.raw`[$@]{1,2}"(?:[^"]|"")*"?`],
    ["meta", String.raw`^[ \t]*#[a-z]+[^\n]*`],
  ]),
  cpp: cLike(keywordSets.cpp, [["meta", String.raw`^[ \t]*#[ \t]*[a-z]+(?:[ \t]*<[^>\n]*>)?`]]),
  go: cLike(keywordSets.go, [["string", bq]]),
  rust: cLike(keywordSets.rust, [["meta", String.raw`#!?\[[^\]\n]*\]`]]),
  kotlin: cLike(keywordSets.kotlin, [["string", String.raw`"""[\s\S]*?(?:"""|$(?![\s\S]))`], ["meta", String.raw`@[A-Za-z_][\w.]*`]]),
  swift: cLike(keywordSets.swift, [["meta", String.raw`@[A-Za-z_]\w*`]]),
  php: cLike(keywordSets.php, [["comment", lineHash], ["variable", String.raw`\$[A-Za-z_]\w*`]]),
  dart: cLike(keywordSets.dart, [["meta", String.raw`@[A-Za-z_]\w*`]]),
  python: {
    keywords: keywordSets.python,
    rules: [
      ["string", String.raw`[rRbBuUfF]{0,2}"""[\s\S]*?(?:"""|$(?![\s\S]))`],
      ["string", String.raw`[rRbBuUfF]{0,2}'''[\s\S]*?(?:'''|$(?![\s\S]))`],
      ["comment", lineHash],
      ["meta", String.raw`^[ \t]*@[A-Za-z_][\w.]*`],
      ["string", `[rRbBuUfF]{0,2}${dq}`],
      ["string", `[rRbBuUfF]{0,2}${sq}`],
      ["number", number],
    ],
    types: true,
  },
  ruby: {
    keywords: keywordSets.ruby,
    rules: [
      ["comment", lineHash],
      ["string", dq],
      ["string", sq],
      ["variable", String.raw`[@$:][A-Za-z_]\w*`],
      ["number", number],
    ],
    types: true,
  },
  sql: {
    keywords: keywordSets.sql,
    caseInsensitive: true,
    rules: [
      ["comment", lineDash],
      ["comment", cBlock],
      ["string", sq],
      ["property", String.raw`"(?:[^"\n]|"")*"?`],
      ["number", number],
    ],
  },
  shell: {
    keywords: keywordSets.shell,
    rules: [
      ["comment", String.raw`(?:^|(?<=\s))#[^\n]*`],
      ["string", dq],
      ["string", sq],
      ["variable", String.raw`\$\{[^}\n]*\}|\$[A-Za-z_\d@#?*!$-]\w*`],
      ["number", number],
    ],
  },
  json: {
    keywords: new Set(),
    rules: [
      ["property", String.raw`"(?:[^"\\\n]|\\.)*"(?=\s*:)`],
      ["string", dq],
      ["comment", lineSlash],
      ["number", String.raw`-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b`],
    ],
  },
  markup: {
    keywords: new Set(),
    identifiers: false,
    rules: [
      ["comment", String.raw`<!--[\s\S]*?(?:-->|$(?![\s\S]))`],
      ["meta", String.raw`<[?!][^>]*>?`],
      ["keyword", String.raw`<\/?[A-Za-z][\w:.-]*|\/?>`],
      ["property", String.raw`[A-Za-z_:][\w:.-]*(?=\s*=)`],
      ["string", dq],
      ["string", sq],
    ],
  },
};

const extLanguages = new Map(
  Object.entries({
    js: [".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".mts", ".cts", ".vue", ".svelte"],
    java: [".java", ".groovy", ".gradle"],
    cs: [".cs"],
    cpp: [".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh", ".hxx", ".ino"],
    go: [".go"],
    rust: [".rs"],
    kotlin: [".kt", ".kts", ".scala"],
    swift: [".swift"],
    php: [".php"],
    dart: [".dart"],
    python: [".py", ".pyw", ".pyi"],
    ruby: [".rb"],
    sql: [".sql"],
    shell: [".sh", ".bash", ".zsh"],
    json: [".json", ".jsonc", ".babelrc", ".eslintrc"],
    markup: [".xml", ".html", ".htm", ".svg", ".csproj", ".props", ".targets", ".config", ".xaml", ".sln.xml", ".resx"],
  }).flatMap(([language, exts]) => exts.map((ext) => [ext, language]))
);

const compiled = new Map();

export function languageForExt(ext) {
  return extLanguages.get(ext) || null;
}

function compile(language) {
  if (compiled.has(language)) return compiled.get(language);
  const definition = languages[language];
  const rules = definition.identifiers === false ? definition.rules : [...definition.rules, ["identifier", ident]];
  const pattern = new RegExp(rules.map(([, source]) => `(${source})`).join("|"), "gm");
  const result = { ...definition, pattern, types: rules.map(([type]) => type) };
  compiled.set(language, result);
  return result;
}

function classifyIdentifier(language, word, text, end) {
  const key = language.caseInsensitive ? word.toLowerCase() : word;
  if (language.keywords.has(key)) return "keyword";
  if (cFamilyLiterals.has(word)) return "literal";
  let next = end;
  while (text[next] === " " || text[next] === "\t") next += 1;
  if (text[next] === "(") return "function";
  if (language.types && /^[A-Z][a-z0-9]/.test(word)) return "type";
  return "plain";
}

// Returns one array of { type, text } tokens per line.
export function highlightLines(text, ext) {
  const languageName = languageForExt(ext);
  if (!languageName || text.length > maxHighlightLength) {
    return text.split("\n").map((line) => [{ type: "plain", text: line }]);
  }

  const language = compile(languageName);
  const tokens = [];
  const push = (type, value) => {
    if (!value) return;
    const last = tokens.at(-1);
    if (last && last.type === type) last.text += value;
    else tokens.push({ type, text: value });
  };

  const pattern = language.pattern;
  pattern.lastIndex = 0;
  let cursor = 0;
  let match;
  while ((match = pattern.exec(text))) {
    if (match[0] === "") {
      pattern.lastIndex += 1;
      continue;
    }
    push("plain", text.slice(cursor, match.index));
    const groupIndex = match.findIndex((group, index) => index > 0 && group !== undefined);
    let type = language.types[groupIndex - 1];
    if (type === "identifier") type = classifyIdentifier(language, match[0], text, pattern.lastIndex);
    push(type, match[0]);
    cursor = pattern.lastIndex;
  }
  push("plain", text.slice(cursor));

  const lines = [[]];
  for (const token of tokens) {
    const parts = token.text.split("\n");
    parts.forEach((part, index) => {
      if (index > 0) lines.push([]);
      if (part) lines.at(-1).push({ type: token.type, text: part });
    });
  }
  return lines;
}
