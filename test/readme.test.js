import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DEFAULT_MCP_URL } from "../lib/config.js";

// MCP directories (Kiro's registry among them) read the README to decide
// whether to list the server: a one-click install link, a privacy policy and
// a support contact. These checks keep those in the README and keep the
// install link pointing at the endpoint the CLI really talks to.

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");

const kiroLinks = () =>
  [...readme.matchAll(/https:\/\/kiro\.dev\/launch\/mcp\/add\?[^)\s"]+/g)].map((m) => new URL(m[0]));

test("README: the Add to Kiro link installs the hosted MCP server", () => {
  const links = kiroLinks();
  assert.ok(links.length >= 1, "no kiro.dev/launch/mcp/add link");
  for (const link of links) {
    assert.equal(link.searchParams.get("name"), "valorbrain");
    const config = JSON.parse(link.searchParams.get("config"));
    assert.equal(config.url, DEFAULT_MCP_URL);
    // The link must never carry a credential: OAuth happens in Kiro.
    assert.equal(config.headers, undefined);
    assert.doesNotMatch(link.href, /vbm_|vb_agent_/);
  }
});

test("README: the JSON shown for Kiro is the config the button installs", () => {
  const [link] = kiroLinks();
  const config = JSON.parse(link.searchParams.get("config"));
  const block = readme.match(/### Kiro[\s\S]*?```json\n([\s\S]*?)```/);
  assert.ok(block, "no JSON block under ### Kiro");
  assert.deepEqual(JSON.parse(block[1]).mcpServers.valorbrain, config);
});

test("README: links the privacy policy, the terms and a support contact", () => {
  assert.match(readme, /https:\/\/valorbrain\.com\.br\/en\/legal\/privacy/);
  assert.match(readme, /https:\/\/valorbrain\.com\.br\/en\/legal\/terms/);
  assert.match(readme, /mailto:valorbrain@valor\.digital/);
  assert.match(readme, /^## Support$/m);
});
