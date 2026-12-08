// Minimal Rust mode for CodeMirror 5 (no external dependencies).
(function (mod) {
  if (typeof exports === "object" && typeof module === "object") {
    mod(require("../../lib/codemirror"));
  } else if (typeof define === "function" && define.amd) {
    define(["../../lib/codemirror"], mod);
  } else {
    mod(CodeMirror);
  }
})(function (CodeMirror) {
  "use strict";

  function wordSet(str) {
    var out = {};
    str.split(" ").forEach(function (w) {
      if (w) out[w] = true;
    });
    return out;
  }

  var keywords = wordSet(
    "as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while yield"
  );
  var atoms = wordSet("true false None Some Ok Err");
  var builtins = wordSet(
    "bool char str i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 String Vec Option Result Box Rc Arc RefCell Cell HashMap HashSet BTreeMap BTreeSet VecDeque Cow"
  );

  function blockComment(stream, state) {
    var maybeEnd = false;
    var ch;
    while ((ch = stream.next()) != null) {
      if (ch === "/" && maybeEnd) {
        state.tokenize = null;
        break;
      }
      maybeEnd = ch === "*";
    }
    return "comment";
  }

  function stringToken(stream, state) {
    var escaped = false;
    var ch;
    while ((ch = stream.next()) != null) {
      if (ch === '"' && !escaped) {
        state.tokenize = null;
        break;
      }
      escaped = !escaped && ch === "\\";
    }
    return "string";
  }

  function rawStringToken(stream, state) {
    var ch;
    while ((ch = stream.next()) != null) {
      if (ch === '"') {
        state.tokenize = null;
        break;
      }
    }
    return "string";
  }

  function charToken(stream, state) {
    var escaped = false;
    var ch;
    while ((ch = stream.next()) != null) {
      if (ch === "'" && !escaped) {
        state.tokenize = null;
        break;
      }
      escaped = !escaped && ch === "\\";
    }
    return "string";
  }

  function tokenBase(stream, state) {
    if (stream.eatSpace()) return null;
    var ch = stream.next();

    if (ch === "/" && stream.eat("/")) {
      stream.skipToEnd();
      return "comment";
    }
    if (ch === "/" && stream.eat("*")) {
      state.tokenize = blockComment;
      return state.tokenize(stream, state);
    }
    if (ch === "r" && (stream.peek() === '"' || stream.peek() === "#")) {
      if (stream.peek() === "#") {
        while (stream.eat("#")) {}
        if (stream.eat('"')) {
          state.tokenize = rawStringToken;
          return "string";
        }
      } else if (stream.eat('"')) {
        state.tokenize = rawStringToken;
        return "string";
      }
    }
    if (ch === '"') {
      state.tokenize = stringToken;
      return state.tokenize(stream, state);
    }
    if (ch === "'") {
      if (/[\w]/.test(stream.peek() || "")) {
        var rest = stream.match(/^[A-Za-z_][A-Za-z0-9_]*/);
        if (rest && stream.peek() === "'") {
          stream.next();
          return "string";
        }
        if (rest) return "variable-2";
        return "string";
      }
      state.tokenize = charToken;
      return state.tokenize(stream, state);
    }
    if (/[0-9]/.test(ch)) {
      stream.match(/^[0-9a-fA-F_xXoObB.]*/);
      stream.match(/^[iuf][0-9]+/);
      return "number";
    }
    if (/[A-Za-z_]/.test(ch)) {
      stream.match(/^\w*/);
      var word = stream.current();
      if (keywords[word]) return "keyword";
      if (atoms[word]) return "atom";
      if (builtins[word]) return "builtin";
      if (stream.peek() === "!") return "def";
      if (/^[A-Z]/.test(word)) return "variable-3";
      return "variable";
    }
    if (/[+\-*/%<>=!&|^~?:.,;]/.test(ch)) {
      stream.match(/^[+\-*/%<>=!&|^~?:.,;]+/);
      return "operator";
    }
    return null;
  }

  CodeMirror.defineMode("rust", function () {
    return {
      startState: function () {
        return { tokenize: null };
      },
      token: function (stream, state) {
        if (state.tokenize) return state.tokenize(stream, state);
        return tokenBase(stream, state);
      },
      lineComment: "//",
      blockCommentStart: "/*",
      blockCommentEnd: "*/",
      closeBrackets: "()[]{}''\"\"",
    };
  });

  CodeMirror.defineMIME("text/x-rust", "rust");
});
