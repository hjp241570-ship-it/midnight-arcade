import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

test("checkpoint recovery exposes the catch game while preserving the published sushi game", () => {
  const home = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
  for (const name of ["neon-catch", "cat-sushi"]) {
    const links = home.match(new RegExp('href="games/' + name + '\\.html"', "g")) ?? [];
    assert.equal(links.length, 1, name + " must retain exactly one homepage entry");
    assert.ok(fs.existsSync(new URL("../games/" + name + ".html", import.meta.url)));
  }
});
