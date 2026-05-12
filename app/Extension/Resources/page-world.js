(() => {
  // src/extension/shims/dispatch.ts
  var POSTMESSAGE_MARKER = "__claude-safari-connector__";
  function findRuntime() {
    const root = globalThis;
    if (typeof root.chrome !== "object" || root.chrome === null) {
      return;
    }
    for (const key of ["browser", "chrome"]) {
      const host = root[key];
      if (typeof host !== "object" || host === null) {
        continue;
      }
      const runtime = host.runtime;
      if (runtime !== undefined && typeof runtime.sendMessage === "function") {
        return runtime;
      }
    }
    return;
  }
  function sendAndSwallow(runtime, payload) {
    try {
      const result = runtime.sendMessage(payload);
      if (isPromiseLike(result)) {
        result.catch(swallowAsyncReject);
      }
    } catch {}
  }
  function swallowAsyncReject(err) {
    const _swallow = err;
  }
  function dispatchCaptured(channel, entry) {
    const payload = { kind: "captured", channel, entry };
    const runtime = findRuntime();
    if (runtime !== undefined) {
      sendAndSwallow(runtime, payload);
      return;
    }
    const win = globalThis.window;
    if (win?.postMessage === undefined) {
      return;
    }
    const envelope = {
      [POSTMESSAGE_MARKER]: true,
      payload
    };
    try {
      win.postMessage(envelope, "*");
    } catch {}
  }
  function isPromiseLike(value) {
    return typeof value === "object" && value !== null && typeof value.then === "function";
  }

  // src/extension/shims/safe-serialize.ts
  var MAX_DEPTH = 8;
  var MAX_NODES = 1000;
  function safeSerialize(input) {
    const seen = new WeakMap;
    const counter = { n: 0 };
    return walk(input, 0, seen, counter);
  }
  function walk(value, depth, seen, counter) {
    try {
      return walkInner(value, depth, seen, counter);
    } catch {
      return "[Serialization failed]";
    }
  }
  function walkInner(value, depth, seen, counter) {
    counter.n += 1;
    if (counter.n > MAX_NODES) {
      return "[Truncated: node budget exceeded]";
    }
    if (depth > MAX_DEPTH) {
      return "[Truncated: depth budget exceeded]";
    }
    if (value === null || value === undefined) {
      return value;
    }
    const t = typeof value;
    if (t === "string" || t === "number" || t === "boolean") {
      return value;
    }
    if (t === "bigint") {
      return `${value.toString()}n`;
    }
    if (t === "symbol") {
      return value.toString();
    }
    if (t === "function") {
      const name = readSafe(value, "name");
      return `[Function: ${typeof name === "string" && name !== "" ? name : "anonymous"}]`;
    }
    let isDate = false;
    let isRegExp = false;
    let isError = false;
    let isMap = false;
    let isSet = false;
    let isArray = false;
    try {
      isDate = value instanceof Date;
      isRegExp = value instanceof RegExp;
      isError = value instanceof Error;
      isMap = value instanceof Map;
      isSet = value instanceof Set;
      isArray = Array.isArray(value);
    } catch {}
    if (isDate) {
      return { __type: "Date", value: value.toISOString() };
    }
    if (isRegExp) {
      return { __type: "RegExp", value: value.toString() };
    }
    if (isError) {
      const e = value;
      return {
        __type: "Error",
        name: e.name,
        message: e.message,
        stack: e.stack
      };
    }
    if (isElementLike(value)) {
      const tag = readSafe(value, "tagName");
      const tagStr = typeof tag === "string" ? tag.toLowerCase() : "unknown";
      return `[object Element <${tagStr}>]`;
    }
    if (isNodeLike(value)) {
      return "[object Node]";
    }
    const obj = value;
    if (seen.has(obj)) {
      return "[Circular]";
    }
    seen.set(obj, true);
    if (isArray) {
      const out2 = [];
      for (const item of value) {
        out2.push(walk(item, depth + 1, seen, counter));
      }
      return out2;
    }
    if (isMap) {
      const out2 = { __type: "Map", entries: [] };
      try {
        for (const [k, v] of value) {
          out2.entries.push([
            walk(k, depth + 1, seen, counter),
            walk(v, depth + 1, seen, counter)
          ]);
        }
      } catch {
        return { __type: "Map", entries: "[Throwing iterator]" };
      }
      return out2;
    }
    if (isSet) {
      const out2 = { __type: "Set", values: [] };
      try {
        for (const v of value) {
          out2.values.push(walk(v, depth + 1, seen, counter));
        }
      } catch {
        return { __type: "Set", values: "[Throwing iterator]" };
      }
      return out2;
    }
    const proto = readPrototypeSafe(value);
    if (proto !== null && proto !== Object.prototype) {
      const ctorName = readConstructorNameSafe(value);
      const out2 = { __type: ctorName };
      for (const key of ownKeysSafe(value)) {
        out2[key] = walkProperty(value, key, depth, seen, counter);
      }
      return out2;
    }
    const out = {};
    for (const key of ownKeysSafe(value)) {
      out[key] = walkProperty(value, key, depth, seen, counter);
    }
    return out;
  }
  function readSafe(obj, key) {
    try {
      return obj[key];
    } catch {
      return;
    }
  }
  function readPrototypeSafe(value) {
    try {
      return Object.getPrototypeOf(value);
    } catch {
      return null;
    }
  }
  function readConstructorNameSafe(value) {
    let ctor;
    try {
      ctor = value.constructor;
    } catch {
      return "Object";
    }
    if (ctor === null || typeof ctor !== "function") {
      return "Object";
    }
    let name;
    try {
      name = ctor.name;
    } catch {
      return "Object";
    }
    return typeof name === "string" && name !== "" ? name : "Object";
  }
  function ownKeysSafe(value) {
    try {
      return Object.keys(value);
    } catch {
      return [];
    }
  }
  function walkProperty(obj, key, depth, seen, counter) {
    let propertyValue;
    try {
      propertyValue = obj[key];
    } catch {
      return "[Throwing getter]";
    }
    return walk(propertyValue, depth + 1, seen, counter);
  }
  function isElementLike(value) {
    if (typeof value !== "object" || value === null) {
      return false;
    }
    const v = value;
    const nodeType = readSafe(v, "nodeType");
    if (typeof nodeType !== "number" || nodeType !== 1) {
      return false;
    }
    const tagName = readSafe(v, "tagName");
    return typeof tagName === "string";
  }
  function isNodeLike(value) {
    if (typeof value !== "object" || value === null) {
      return false;
    }
    const nodeType = readSafe(value, "nodeType");
    return typeof nodeType === "number";
  }

  // src/extension/shims/console.ts
  var MAX_ARG_BYTES = 2 * 1024;
  var MAX_ENTRY_BYTES = 16 * 1024;
  var TRUNCATED_SUFFIX = "…[truncated]";
  var ENTRY_TRUNCATED_MARKER = `[entry truncated: total exceeded ${MAX_ENTRY_BYTES / 1024}KB]`;
  var utf8Encoder = new TextEncoder;
  var utf8Decoder = new TextDecoder("utf-8");
  function byteLength(str) {
    return utf8Encoder.encode(str).length;
  }
  function truncateToBytes(str, maxBytes) {
    const encoded = utf8Encoder.encode(str);
    if (encoded.length <= maxBytes) {
      return str;
    }
    let cut = maxBytes;
    while (cut > 0 && encoded[cut] !== undefined && (encoded[cut] & 192) === 128) {
      cut -= 1;
    }
    return utf8Decoder.decode(encoded.slice(0, cut));
  }
  var CONSOLE_LEVELS = ["log", "info", "warn", "error", "debug", "trace"];
  var INSTALL_MARKER = Symbol.for("csc.shims.console.installed");
  function installConsoleShim(target = globalThis.console) {
    if (target === undefined) {
      return noop;
    }
    const writable = target;
    if (writable[INSTALL_MARKER] === true) {
      return noop;
    }
    const originals = {};
    for (const level of CONSOLE_LEVELS) {
      const original = target[level];
      if (typeof original !== "function") {
        continue;
      }
      originals[level] = original.bind(target);
      const wrapped = makeWrapper(level, originals[level]);
      writable[level] = wrapped;
    }
    writable[INSTALL_MARKER] = true;
    return () => {
      for (const level of CONSOLE_LEVELS) {
        const orig = originals[level];
        if (orig !== undefined) {
          writable[level] = orig;
        }
      }
      delete writable[INSTALL_MARKER];
    };
  }
  function makeWrapper(level, original) {
    return function wrapped(...args) {
      try {
        original(...args);
      } catch {}
      try {
        const cappedArgs = args.map((arg) => capArgSize(safeSerialize(arg)));
        const entry = {
          t: Date.now(),
          level,
          args: capEntryTotal(cappedArgs)
        };
        const url = readLocationHref();
        if (url !== undefined) {
          entry.url = url;
        }
        const stack = captureStack();
        if (stack !== undefined) {
          entry.stack = stack;
        }
        dispatchCaptured("console", entry);
      } catch {}
    };
  }
  function capEntryTotal(args) {
    let total = 0;
    const out = [];
    for (const arg of args) {
      const len = approximateByteLength(arg);
      if (total + len > MAX_ENTRY_BYTES) {
        out.push(ENTRY_TRUNCATED_MARKER);
        return out;
      }
      out.push(arg);
      total += len;
    }
    return out;
  }
  function approximateByteLength(value) {
    if (typeof value === "string") {
      return byteLength(value);
    }
    try {
      const json = JSON.stringify(value);
      return typeof json === "string" ? byteLength(json) : 0;
    } catch {
      return 0;
    }
  }
  function capArgSize(value) {
    if (typeof value === "string") {
      return byteLength(value) <= MAX_ARG_BYTES ? value : truncateToBytes(value, MAX_ARG_BYTES) + TRUNCATED_SUFFIX;
    }
    let serialized;
    try {
      serialized = JSON.stringify(value);
    } catch {
      return value;
    }
    if (typeof serialized !== "string" || byteLength(serialized) <= MAX_ARG_BYTES) {
      return value;
    }
    return truncateToBytes(serialized, MAX_ARG_BYTES) + TRUNCATED_SUFFIX;
  }
  function readLocationHref() {
    const loc = globalThis.location;
    if (loc === undefined) {
      return;
    }
    return typeof loc.href === "string" ? loc.href : undefined;
  }
  function captureStack() {
    const stack = new Error("stack").stack;
    return typeof stack === "string" ? stack : undefined;
  }
  function noop() {}

  // src/extension/shims/network.ts
  var MAX_BODY_BYTES = 64 * 1024;
  var SENSITIVE_HEADERS = new Set([
    "authorization",
    "authentication",
    "authentication-info",
    "bearer",
    "cookie",
    "set-cookie",
    "proxy-authorization",
    "x-api-key",
    "x-auth-token",
    "x-session-token",
    "x-access-token",
    "x-refresh-token",
    "x-csrf-token",
    "x-xsrf-token",
    "x-amz-security-token",
    "x-goog-api-key",
    "anthropic-api-key",
    "x-anthropic-api-key",
    "openai-api-key"
  ]);
  var PII_HEADERS = new Set([
    "x-forwarded-for",
    "x-real-ip"
  ]);
  var SENSITIVE_QUERY_PARAMS = new Set([
    "token",
    "password",
    "pwd",
    "secret",
    "api_key",
    "apikey",
    "access_token",
    "auth",
    "auth_token",
    "id_token",
    "refresh_token",
    "client_secret",
    "code",
    "nonce",
    "assertion",
    "session",
    "sid",
    "jsessionid"
  ]);
  var REDACTED_PLACEHOLDER = "<redacted>";
  function redactUrl(url) {
    if (url === "") {
      return url;
    }
    let parsed;
    try {
      parsed = new URL(url, "https://__csc_redact_base__/");
    } catch {
      return url;
    }
    let mutated = false;
    if (parsed.username !== "" || parsed.password !== "") {
      if (parsed.username !== "") {
        parsed.username = REDACTED_PLACEHOLDER;
      }
      if (parsed.password !== "") {
        parsed.password = REDACTED_PLACEHOLDER;
      }
      mutated = true;
    }
    const params = parsed.searchParams;
    const keys = [];
    for (const key of params.keys()) {
      keys.push(key);
    }
    for (const key of keys) {
      if (SENSITIVE_QUERY_PARAMS.has(key.toLowerCase())) {
        params.set(key, REDACTED_PLACEHOLDER);
        mutated = true;
      }
    }
    if (parsed.hash.length > 1) {
      const redactedHash = redactUrlFragment(parsed.hash);
      if (redactedHash !== parsed.hash) {
        parsed.hash = redactedHash;
        mutated = true;
      }
    }
    if (!mutated) {
      return url;
    }
    if (parsed.hostname === "__csc_redact_base__") {
      return parsed.pathname + parsed.search + parsed.hash;
    }
    return parsed.toString();
  }
  function redactUrlFragment(hashWithLeadingHash) {
    const inner = hashWithLeadingHash.slice(1);
    let params;
    try {
      params = new URLSearchParams(inner);
    } catch {
      return hashWithLeadingHash;
    }
    if (!inner.includes("=")) {
      return hashWithLeadingHash;
    }
    let mutated = false;
    const keys = [];
    for (const key of params.keys()) {
      keys.push(key);
    }
    for (const key of keys) {
      if (SENSITIVE_QUERY_PARAMS.has(key.toLowerCase())) {
        params.set(key, REDACTED_PLACEHOLDER);
        mutated = true;
      }
    }
    if (!mutated) {
      return hashWithLeadingHash;
    }
    return `#${params.toString()}`;
  }
  function redactHeaders(headers) {
    for (const key of Object.keys(headers)) {
      const lower = key.toLowerCase();
      if (SENSITIVE_HEADERS.has(lower) || PII_HEADERS.has(lower)) {
        headers[key] = REDACTED_PLACEHOLDER;
      }
    }
    return headers;
  }
  function redactFormEncodedBody(body) {
    if (body === "") {
      return body;
    }
    let params;
    try {
      params = new URLSearchParams(body);
    } catch {
      return body;
    }
    let mutated = false;
    const keys = [];
    for (const key of params.keys()) {
      keys.push(key);
    }
    for (const key of keys) {
      if (SENSITIVE_QUERY_PARAMS.has(key.toLowerCase())) {
        params.set(key, REDACTED_PLACEHOLDER);
        mutated = true;
      }
    }
    return mutated ? params.toString() : body;
  }
  function isFormEncoded(contentType) {
    if (typeof contentType !== "string") {
      return false;
    }
    return contentType.toLowerCase().startsWith("application/x-www-form-urlencoded");
  }
  function maybeRedactBody(body, headers) {
    if (typeof body !== "string" || body === "") {
      return body;
    }
    if (headers === undefined) {
      return body;
    }
    if (!isFormEncoded(headers["content-type"])) {
      return body;
    }
    if (body.startsWith("[unread body:")) {
      return body;
    }
    return redactFormEncodedBody(body);
  }
  var INSTALL_MARKER_FETCH = Symbol.for("csc.shims.network.fetch.installed");
  var INSTALL_MARKER_XHR = Symbol.for("csc.shims.network.xhr.installed");
  function installNetworkShim(target) {
    const resolved = target ?? globalThis;
    const teardownFetch = installFetchShim(resolved);
    const teardownXhr = installXhrShim(resolved);
    return () => {
      teardownFetch();
      teardownXhr();
    };
  }
  function installFetchShim(target) {
    const original = target.fetch;
    if (typeof original !== "function") {
      return noop2;
    }
    if (target[INSTALL_MARKER_FETCH] === true) {
      return noop2;
    }
    const wrapped = (input, init) => {
      const start = Date.now();
      const meta = extractFetchMeta(input, init);
      let response;
      return original.call(target, input, init).then((res) => {
        response = res;
        return cloneAndCapture(res, meta, start);
      }).then(() => response).catch((err) => {
        const entry = {
          t: start,
          durationMs: Date.now() - start,
          type: "fetch",
          method: meta.method,
          url: meta.url,
          error: err instanceof Error ? err.message : String(err)
        };
        if (meta.requestHeaders !== undefined) {
          entry.requestHeaders = meta.requestHeaders;
        }
        if (meta.requestBody !== undefined) {
          entry.requestBody = meta.requestBody;
        }
        if (meta.requestTruncated === true) {
          entry.requestTruncated = true;
        }
        dispatchCaptured("network", entry);
        throw err;
      });
    };
    target.fetch = wrapped;
    target[INSTALL_MARKER_FETCH] = true;
    return () => {
      target.fetch = original;
      delete target[INSTALL_MARKER_FETCH];
    };
  }
  function extractFetchMeta(input, init) {
    let method = "GET";
    let url = "";
    const requestHeaders = {};
    if (typeof input === "string") {
      url = input;
    } else if (input instanceof URL) {
      url = input.toString();
    } else if (typeof input === "object" && input !== null) {
      const r = input;
      if (typeof r.url === "string") {
        url = r.url;
      }
      if (typeof r.method === "string") {
        method = r.method;
      }
      if (r.headers !== undefined) {
        mergeHeaders(requestHeaders, r.headers);
      }
    }
    if (typeof init === "object" && init !== null) {
      const i = init;
      if (typeof i.method === "string") {
        method = i.method;
      }
      if (i.headers !== undefined) {
        mergeHeaders(requestHeaders, i.headers);
      }
    }
    const out = { method: method.toUpperCase(), url: redactUrl(url) };
    if (Object.keys(requestHeaders).length > 0) {
      out.requestHeaders = redactHeaders(requestHeaders);
    }
    const extracted = readInitBody(init);
    if (extracted.value !== undefined) {
      out.requestBody = maybeRedactBody(extracted.value, out.requestHeaders);
    }
    if (extracted.truncated) {
      out.requestTruncated = true;
    }
    return out;
  }
  function readInitBody(init) {
    if (typeof init !== "object" || init === null) {
      return { value: undefined, truncated: false };
    }
    const body = init.body;
    if (body === undefined || body === null) {
      return { value: body === null ? null : undefined, truncated: false };
    }
    if (typeof body === "string") {
      return capBodyString(body);
    }
    if (body instanceof URLSearchParams) {
      return capBodyString(body.toString());
    }
    const ctor = body.constructor?.name ?? typeof body;
    return { value: `[unread body: ${ctor}]`, truncated: false };
  }
  function mergeHeaders(out, headers) {
    if (typeof headers !== "object" || headers === null) {
      return;
    }
    const maybeEntries = headers.entries;
    if (typeof maybeEntries === "function") {
      try {
        for (const [key, value] of headers.entries()) {
          if (typeof key === "string" && typeof value === "string") {
            out[key.toLowerCase()] = value;
          }
        }
        return;
      } catch {}
    }
    if (Array.isArray(headers)) {
      for (const pair of headers) {
        if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" && typeof pair[1] === "string") {
          out[pair[0].toLowerCase()] = pair[1];
        }
      }
      return;
    }
    for (const [k, v] of Object.entries(headers)) {
      if (typeof v === "string") {
        out[k.toLowerCase()] = v;
      }
    }
  }
  async function streamCapBody(body, maxBytes) {
    const reader = body.getReader();
    let totalBytes = 0;
    const chunks = [];
    let truncated = false;
    try {
      while (true) {
        const result = await reader.read();
        if (result.done) {
          break;
        }
        const value = result.value;
        if (value === undefined || value.byteLength === 0) {
          continue;
        }
        if (totalBytes + value.byteLength > maxBytes) {
          const remaining = maxBytes - totalBytes;
          if (remaining > 0) {
            chunks.push(value.subarray(0, remaining));
            totalBytes += remaining;
          }
          truncated = true;
          if (typeof reader.cancel === "function") {
            try {
              await reader.cancel();
            } catch {}
          }
          break;
        }
        chunks.push(value);
        totalBytes += value.byteLength;
      }
    } finally {
      try {
        const release = reader.releaseLock;
        if (typeof release === "function") {
          release.call(reader);
        }
      } catch {}
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const end = findCleanCutPoint(merged, merged.length);
    const text = new TextDecoder("utf-8", { fatal: false }).decode(merged.subarray(0, end));
    return { value: text, truncated };
  }
  async function cloneAndCapture(res, meta, start) {
    if (typeof res !== "object" || res === null) {
      return;
    }
    const r = res;
    const entry = {
      t: start,
      type: "fetch",
      method: meta.method,
      url: meta.url
    };
    if (meta.requestHeaders !== undefined) {
      entry.requestHeaders = meta.requestHeaders;
    }
    if (meta.requestBody !== undefined) {
      entry.requestBody = meta.requestBody;
    }
    if (meta.requestTruncated === true) {
      entry.requestTruncated = true;
    }
    if (typeof r.status === "number") {
      entry.status = r.status;
    }
    if (r.headers !== undefined) {
      const responseHeaders = {};
      try {
        for (const [key, value] of r.headers.entries()) {
          if (typeof key === "string" && typeof value === "string") {
            responseHeaders[key.toLowerCase()] = value;
          }
        }
        entry.responseHeaders = redactHeaders(responseHeaders);
      } catch {}
    }
    if (typeof r.clone === "function") {
      try {
        const cloned = r.clone();
        let captured;
        const clonedBody = cloned.body;
        if (clonedBody !== undefined && clonedBody !== null && typeof clonedBody.getReader === "function") {
          captured = await streamCapBody(clonedBody, MAX_BODY_BYTES);
        } else if (typeof cloned.text === "function") {
          const text = await cloned.text();
          captured = capBodyString(text);
        } else {
          return;
        }
        const { value, truncated } = captured;
        const maybeRedacted = maybeRedactBody(value, entry.responseHeaders);
        entry.responseBody = typeof maybeRedacted === "string" ? maybeRedacted : value;
        if (truncated) {
          entry.responseTruncated = true;
        }
      } catch (err) {
        entry.error = err instanceof Error ? err.message : String(err);
      }
    }
    entry.durationMs = Date.now() - start;
    dispatchCaptured("network", entry);
  }
  var XHR_STATE = Symbol.for("csc.shims.network.xhr.state");
  function installXhrShim(target) {
    const ctor = target.XMLHttpRequest;
    if (typeof ctor !== "function") {
      return noop2;
    }
    if (target[INSTALL_MARKER_XHR] === true) {
      return noop2;
    }
    const proto = ctor.prototype;
    const originalOpen = proto.open;
    const originalSend = proto.send;
    const originalSetHeader = proto.setRequestHeader;
    proto.open = function patchedOpen(...args) {
      const method = typeof args[0] === "string" ? args[0] : "GET";
      const url = redactUrl(parseXhrUrl(args[1]));
      const state = {
        method: method.toUpperCase(),
        url,
        requestHeaders: {},
        requestBody: undefined,
        requestTruncated: false,
        start: 0,
        captured: false
      };
      this[XHR_STATE] = state;
      originalOpen.apply(this, args);
    };
    proto.setRequestHeader = function patchedSetHeader(name, value) {
      const state = this[XHR_STATE];
      if (state !== undefined) {
        state.requestHeaders[name.toLowerCase()] = value;
      }
      originalSetHeader.call(this, name, value);
    };
    proto.send = function patchedSend(body) {
      const state = this[XHR_STATE];
      if (state !== undefined) {
        state.start = Date.now();
        const extracted = serializeXhrBody(body);
        state.requestBody = extracted.value;
        state.requestTruncated = extracted.truncated;
        const finish = makeXhrFinishHandler(this, state);
        try {
          this.addEventListener("loadend", finish);
        } catch {}
      }
      originalSend.call(this, body);
    };
    target[INSTALL_MARKER_XHR] = true;
    return () => {
      proto.open = originalOpen;
      proto.send = originalSend;
      proto.setRequestHeader = originalSetHeader;
      delete target[INSTALL_MARKER_XHR];
    };
  }
  function parseXhrUrl(value) {
    if (typeof value === "string") {
      return value;
    }
    if (value instanceof URL) {
      return value.toString();
    }
    return "";
  }
  function makeXhrFinishHandler(xhr, state) {
    return () => {
      if (state.captured) {
        return;
      }
      state.captured = true;
      captureXhrCompletion(xhr, state);
    };
  }
  function serializeXhrBody(body) {
    if (body === undefined || body === null) {
      return { value: body === null ? null : undefined, truncated: false };
    }
    if (typeof body === "string") {
      return capBodyString(body);
    }
    if (body instanceof URLSearchParams) {
      return capBodyString(body.toString());
    }
    const ctor = body.constructor?.name ?? typeof body;
    return { value: `[unread body: ${ctor}]`, truncated: false };
  }
  function captureXhrCompletion(xhr, state) {
    const entry = {
      t: state.start,
      durationMs: Date.now() - state.start,
      type: "xhr",
      method: state.method,
      url: state.url
    };
    if (Object.keys(state.requestHeaders).length > 0) {
      entry.requestHeaders = redactHeaders({ ...state.requestHeaders });
    }
    if (state.requestBody !== undefined) {
      entry.requestBody = maybeRedactBody(state.requestBody, entry.requestHeaders);
    }
    if (state.requestTruncated) {
      entry.requestTruncated = true;
    }
    if (typeof xhr.status === "number") {
      entry.status = xhr.status;
    }
    if (typeof xhr.getAllResponseHeaders === "function") {
      try {
        const raw = xhr.getAllResponseHeaders();
        entry.responseHeaders = redactHeaders(parseRawHeaders(raw));
      } catch {}
    }
    const body = readXhrResponseBody(xhr);
    if (body !== undefined) {
      const { value, truncated } = capBodyString(body);
      const maybeRedacted = maybeRedactBody(value, entry.responseHeaders);
      entry.responseBody = typeof maybeRedacted === "string" ? maybeRedacted : value;
      if (truncated) {
        entry.responseTruncated = true;
      }
    }
    if (typeof xhr.status === "number" && xhr.status === 0) {
      entry.error = "network error or aborted";
    }
    dispatchCaptured("network", entry);
  }
  function readXhrResponseBody(xhr) {
    const responseType = typeof xhr.responseType === "string" ? xhr.responseType : "";
    if ((responseType === "" || responseType === "text") && typeof xhr.responseText === "string") {
      return xhr.responseText;
    }
    if (responseType === "json" && xhr.response !== undefined) {
      try {
        return JSON.stringify(xhr.response);
      } catch {
        return;
      }
    }
    return;
  }
  function parseRawHeaders(raw) {
    const out = {};
    for (const line of raw.split(/\r?\n/)) {
      const idx = line.indexOf(":");
      if (idx === -1) {
        continue;
      }
      const key = line.slice(0, idx).trim().toLowerCase();
      const value = line.slice(idx + 1).trim();
      if (key !== "") {
        out[key] = value;
      }
    }
    return out;
  }
  var utf8Encoder2 = new TextEncoder;
  var utf8Decoder2 = new TextDecoder("utf-8");
  function byteLength2(str) {
    return utf8Encoder2.encode(str).length;
  }
  function findCleanCutPoint(buf, cut) {
    if (cut <= 0) {
      return 0;
    }
    const upperBound = Math.min(cut, buf.length);
    let i = upperBound;
    while (i > 0 && (buf[i - 1] & 192) === 128) {
      i -= 1;
    }
    if (i === 0) {
      return 0;
    }
    const lead = buf[i - 1];
    if ((lead & 128) === 0) {
      return i;
    }
    let needed;
    if ((lead & 224) === 192) {
      needed = 1;
    } else if ((lead & 240) === 224) {
      needed = 2;
    } else if ((lead & 248) === 240) {
      needed = 3;
    } else {
      return i - 1;
    }
    const haveContinuations = upperBound - i;
    if (haveContinuations === needed) {
      return upperBound;
    }
    return i - 1;
  }
  function truncateToBytes2(str, maxBytes) {
    const encoded = utf8Encoder2.encode(str);
    if (encoded.length <= maxBytes) {
      return str;
    }
    const cut = findCleanCutPoint(encoded, maxBytes);
    return utf8Decoder2.decode(encoded.slice(0, cut));
  }
  function capBodyString(text) {
    if (text.length > MAX_BODY_BYTES) {
      const sliced = text.slice(0, MAX_BODY_BYTES);
      return { value: truncateToBytes2(sliced, MAX_BODY_BYTES), truncated: true };
    }
    if (byteLength2(text) <= MAX_BODY_BYTES) {
      return { value: text, truncated: false };
    }
    return { value: truncateToBytes2(text, MAX_BODY_BYTES), truncated: true };
  }
  function noop2() {}

  // src/extension/shims/page-world/index.ts
  installConsoleShim();
  installNetworkShim();
})();
