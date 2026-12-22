import assert from "node:assert/strict";
import { chatModelConfig, chatModelEndpoint } from "./model-provider.mjs";
import { fetchResponsesCompletion } from "./model-usage.mjs";

const image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAUAAAACgCAIAAADywSLLAAACBElEQVR4nO3aMQrEMAwAwfjI/7+s/OACKeIszLRuBGJR4zUzB9D02z0A8JyAIUzAECZgCBMwhAkYwgQMYQKGMAFD2HnzvtZLg/Dfjg9zlv/95bvAECZgCBMwhAkYwgQMYQKGMAFDmIAhTMAQJmAIEzCECRjCBAxhAoYwAUOYgCFMwBAmYAgTMIQJGMIEDGEChjABQ5iAIUzAECZgCBMwhAkYwgQMYQKGMAFDmIAhTMAQJmAIEzCECRjCBAxhAoYwAUOYgCFMwBAmYAgTMIQJGMIEDGEChjABQ5iAIUzAECZgCBMwhAkYwgQMYQKGMAFDmIAhTMAQJmAIEzCECRjCBAxhAoYwAUOYgCFMwBAmYAgTMIQJGMIEDGEChjABQ5iAIUzAECZgCBMwhAkYwgQMYQKGMAFDmIAhTMAQJmAIEzCECRjCBAxhAoYwAUOYgCFMwBAmYAgTMIQJGMIEDGEChjABQ5iAIUzAECZgCBMwhAkYwgQMYQKGMAFDmIAhTMAQJmAIEzCECRjCBAxhAoYwAUOYgCFMwBAmYAgTMIQJGMIEDGEChjABQ5iAIUzAECZgCBMwhAkYwgQMYQKGMAFDmIAhTMAQJmAIWzOzewbgIRcYwgQMYQKGMAFDmIAhTMAQJmAIEzCECRjCBAxhAoYwAUOYgCFMwBAmYAgTMIQJGMIEDEfXBZY4CzvjNKhtAAAAAElFTkSuQmCC";
let failed = false;
for (const id of ["sol62", "fangzhou62"]) {
  const config = chatModelConfig(process.env, id);
  for (const kind of ["text", "image", "code"]) {
    try {
      if (!config.apiKey) throw new Error("missing_credential");
      const question = kind === "text" ? "Reply exactly PROBE_OK." : kind === "image"
        ? "Identify the colors of the left and right squares. Reply in English."
        : 'Return only JSON with a code field containing JavaScript: export function add(a,b) that returns a+b. No markdown.';
      const content = [{ type: "input_text", text: question },
        ...(kind === "image" ? [{ type: "input_image", image_url: image }] : [])];
      const { response, data } = await fetchResponsesCompletion("evolve", config.model, chatModelEndpoint(config), {
        method: "POST", headers: { ...config.headers, Authorization: "Bearer " + config.apiKey,
          "Content-Type": "application/json", "User-Agent": "midnight-arcade-project-evolver/1.0", Accept: "text/event-stream" },
        body: JSON.stringify({ model: config.model, instructions: "Follow the user request precisely. Return only the requested answer.", input: [{role: "user", content}],
          stream: true, store: false, max_output_tokens: 512 }),
        redirect: "error", signal: AbortSignal.timeout(120_000),
      });
      assert.equal(response.ok, true);
      const text = data?.choices?.[0]?.message?.content ?? "";
      if (kind === "text") assert.match(text, /PROBE_OK/);
      if (kind === "image") { assert.match(text, /red/i); assert.match(text, /blue/i); }
      if (kind === "code") {
        const {code} = JSON.parse(text);
        assert.equal(typeof code, "string");
        // Syntax-only check; generated code is never executed in this credential-bearing job.
        const { spawnSync } = await import("node:child_process");
        assert.equal(spawnSync(process.execPath, ["--input-type=module", "--check"], {input: code}).status, 0);
        assert.match(code, /export\s+function\s+add/);
        assert.match(code, /return\s+a\s*\+\s*b/);
      }
      console.log(JSON.stringify({event:"provider_probe",provider:id,model:config.model,kind,ok:true}));
    } catch {
      failed = true;
      console.error(JSON.stringify({event:"provider_probe",provider:id,model:config.model,kind,ok:false}));
    }
  }
}
if (failed) process.exitCode = 1;
