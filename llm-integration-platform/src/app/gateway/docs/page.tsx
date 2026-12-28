import Link from 'next/link';
import { Header } from '@/components/header';

export const metadata = { title: 'Nexus API guide' };

const H2 = ({ id, children }: { id: string; children: React.ReactNode }) => <h2 id={id} className="scroll-mt-24 text-xl font-semibold pt-4">{children}</h2>;
const Code = ({ children }: { children: string }) => <pre className="overflow-x-auto rounded-xl border border-white/10 bg-black/30 p-4 text-xs leading-relaxed">{children}</pre>;

const TOC = [['start', 'Start in 3 steps'], ['openclaw', 'OpenClaw'], ['apps', 'Other apps'], ['devices', 'Models on your devices'], ['power', 'On, off and asleep'], ['limits', 'Limits'], ['errors', 'Errors'], ['security', 'Keeping it safe'], ['faq', 'Questions']];

export default function GatewayDocs() {
  return (
    <>
      <Header title="API guide" subtitle="Use Nexus models from OpenClaw, your code and other AI apps" />
      <div className="px-4 md:px-6 lg:px-8 py-6 grid gap-8 lg:grid-cols-[12rem_1fr] max-w-6xl">
        <nav aria-label="On this page" className="hidden lg:block sticky top-24 self-start space-y-1 text-sm">
          {TOC.map(([id, t]) => <a key={id} href={`#${id}`} className="block rounded-md px-2 py-1 text-muted-foreground hover:bg-white/5 hover:text-foreground">{t}</a>)}
          <Link href="/gateway" className="mt-3 block rounded-md px-2 py-1 text-primary">← Back to API access</Link>
        </nav>
        <article className="space-y-4 max-w-3xl text-sm leading-relaxed text-foreground/90">
          <p className="text-base">Nexus gives your models an address that works like OpenAI&apos;s. Any app that can talk to OpenAI can talk to your own models instead, by changing two settings: the <b>address</b> and the <b>key</b>.</p>

          <H2 id="start">Start in 3 steps</H2>
          <ol className="list-decimal pl-5 space-y-1">
            <li>Open <Link className="text-primary underline" href="/gateway">API access</Link> and switch a model <b>on</b>.</li>
            <li>Create a key, named after the app that will use it. Copy it: it is shown once.</li>
            <li>In your app choose &quot;OpenAI compatible&quot; and paste the address (it ends in <code>/v1</code>), the key and the model name.</li>
          </ol>
          <Code>{`curl https://YOUR-NEXUS/v1/chat/completions \\
  -H "Authorization: Bearer nxk_..." -H "Content-Type: application/json" \\
  -d '{"model":"MODEL-NAME","messages":[{"role":"user","content":"Hello!"}]}'`}</Code>

          <H2 id="openclaw">OpenClaw</H2>
          <p>Add Nexus as a model provider in <code>~/.openclaw/openclaw.json</code> (or with <code>openclaw config edit</code>), then restart the OpenClaw gateway. The API page builds this block for you with your models filled in.</p>
          <Code>{`{
  "models": {
    "mode": "merge",
    "providers": {
      "nexus": {
        "baseUrl": "https://YOUR-NEXUS/v1",
        "apiKey": "nxk_...",
        "api": "openai-completions",
        "models": [
          { "id": "MODEL-NAME", "name": "MODEL-NAME (Nexus)", "reasoning": false, "input": ["text"],
            "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
            "contextWindow": 16384, "maxTokens": 4096 }
        ]
      }
    }
  },
  "agents": { "defaults": { "model": { "primary": "nexus/MODEL-NAME" } } }
}`}</Code>
          <ul className="list-disc pl-5 space-y-1">
            <li>Use <code>&quot;api&quot;: &quot;openai-completions&quot;</code>. Nexus does not offer the newer Responses API yet.</li>
            <li>OpenClaw sends long instructions and many tools. Small models (under ~3B) answer, but they are weak at using tools; pick the largest model your server can hold for agent work.</li>
            <li>Tool calls, streaming and token counts are supported. Extra fields OpenClaw sends (such as <code>store</code>) are ignored safely.</li>
          </ul>

          <H2 id="apps">Other apps</H2>
          <div className="overflow-x-auto"><table className="w-full text-xs border-collapse">
            <thead><tr className="text-left text-muted-foreground"><th className="py-2 pr-4">App</th><th className="py-2">Where to put the settings</th></tr></thead>
            <tbody className="[&_td]:py-2 [&_td]:pr-4 [&_tr]:border-t [&_tr]:border-white/10">
              <tr><td>OpenAI Python / JS library</td><td><code>OpenAI(base_url=…, api_key=…)</code>; nothing else changes.</td></tr>
              <tr><td>Open WebUI</td><td>Admin settings → Connections → OpenAI API: address and key.</td></tr>
              <tr><td>Continue (VS Code)</td><td>Model provider &quot;openai&quot; with <code>apiBase</code> set to the address.</td></tr>
              <tr><td>LangChain / LlamaIndex</td><td><code>ChatOpenAI(base_url=…, api_key=…, model=…)</code> / <code>OpenAILike(api_base=…)</code>.</td></tr>
              <tr><td>n8n, Flowise, AnythingLLM, Jan</td><td>Create an OpenAI credential and set its base URL to the address.</td></tr>
            </tbody></table></div>
          <p>Supported: <code>GET /v1/models</code>, <code>GET /v1/models/&lt;name&gt;</code>, <code>POST /v1/chat/completions</code> (streaming, tools, JSON mode, stop words, seed) and <code>POST /v1/completions</code>. Keys work in <code>Authorization: Bearer</code> or <code>X-Api-Key</code>. Browser apps are allowed (CORS).</p>

          <H2 id="devices">Models on your devices</H2>
          <p>The Nexus desktop app can share the model it has loaded. Turn on <b>Use this device from your own apps</b> on its Connect page. The model then appears in <code>/v1/models</code> as <code>model@device</code>. Only keys from the same account can use it, one request at a time, and the device stops sharing when you switch it off, load another model or close the app. Requests travel through your Nexus server, so the device needs no open ports.</p>

          <H2 id="power">On, off and asleep</H2>
          <ul className="list-disc pl-5 space-y-1">
            <li><b>Off</b>: apps cannot see or use the model, and it uses no memory.</li>
            <li><b>On</b>: apps can use it. It stays in memory while in use.</li>
            <li><b>Asleep</b>: switched on but unused for a while, so it was unloaded to free memory. With <b>Wake on request</b> on, the next request starts it again (a few seconds); with it off, requests get a &quot;model is off&quot; error.</li>
          </ul>

          <H2 id="limits">Limits</H2>
          <ul className="list-disc pl-5 space-y-1">
            <li>Each key has a requests-per-minute limit and a limit on requests at the same time (default 60 and 2).</li>
            <li>Answers are capped at 4,096 tokens (2,048 on devices); server models see up to 16,384 tokens of conversation.</li>
            <li>At most two models are awake at once; a model only starts if it fits in half of the free memory.</li>
          </ul>

          <H2 id="errors">Errors</H2>
          <div className="overflow-x-auto"><table className="w-full text-xs border-collapse">
            <thead><tr className="text-left text-muted-foreground"><th className="py-2 pr-4">Code</th><th className="py-2 pr-4">Meaning</th><th className="py-2">What to do</th></tr></thead>
            <tbody className="[&_td]:py-2 [&_td]:pr-4 [&_tr]:border-t [&_tr]:border-white/10">
              <tr><td>401 invalid_api_key</td><td>Key missing, mistyped or revoked</td><td>Create a new key.</td></tr>
              <tr><td>404 model_not_found</td><td>Model is off, misspelled, or not allowed for this key</td><td>Check the name in <code>/v1/models</code>; switch it on.</td></tr>
              <tr><td>429 rate_limit_exceeded</td><td>Too many requests</td><td>Wait the seconds in the Retry-After header; SDKs do this automatically.</td></tr>
              <tr><td>400 context_length_exceeded</td><td>The conversation is longer than the model can read</td><td>Shorten the history or use a model with a larger window.</td></tr>
              <tr><td>503 model_off / model_unavailable</td><td>Model asleep with wake off, or not enough free memory</td><td>Start it on the API page, or stop another model.</td></tr>
              <tr><td>501 not_supported</td><td>Endpoint Nexus does not offer (embeddings, Responses API)</td><td>Use chat completions.</td></tr>
            </tbody></table></div>

          <H2 id="security">Keeping it safe</H2>
          <ul className="list-disc pl-5 space-y-1">
            <li>Keys are stored only as fingerprints; Nexus cannot show a key again. Revoking takes effect on the next request.</li>
            <li>Give each app its own key. Limit a key to specific models when you create it through the API (<code>models</code> list).</li>
            <li>Only admins can switch server models on or off. Device sharing is the device owner&apos;s choice and off by default.</li>
            <li>Use HTTPS for anything beyond testing.</li>
          </ul>

          <H2 id="faq">Questions</H2>
          <p><b>Why is the first answer slow?</b> The model was asleep and is loading into memory. Later answers are fast.</p>
          <p><b>Can several apps share one model?</b> Yes; each uses its own key, and the server answers up to two requests per model at the same time.</p>
          <p><b>Does it work offline?</b> Your apps need to reach the Nexus server; the models themselves never call the internet.</p>
        </article>
      </div>
    </>
  );
}
