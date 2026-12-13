import { DocPage, DocNext, DocCurl } from '@/components/brand/doc-page';

export const metadata = {
  title: 'Quickstart · Promptsheon',
};

export default function Quickstart() {
  return (
    <DocPage
      title="Quickstart"
      subtitle="Stand up a workspace in under sixty seconds, then create your first capability."
    >
      <h2>1. Run the server and reach the dashboard</h2>
      <DocCurl cmd="pnpm install && pnpm dev" />
      <p>The control plane is at <code>http://localhost:3000/app</code>. OpenAPI is at <code>/api/openapi.json</code>.</p>

      <h2>2. Create the admin and org</h2>
      <DocCurl
        cmd={`curl -X POST http://127.0.0.1:8080/api/bootstrap/admin \\
  -H 'content-type: application/json' \\
  -d '{"adminName":"Ada","adminEmail":"ada@example.com","orgName":"Acme AI"}'`}
      />
      <p>The response carries the admin&apos;s API key in <code>apiKey</code>. Keep it as <code>PROMPTSHEON_API_KEY</code>: once an admin exists, only an admin can set or test the model provider.</p>

      <h2 id="model-provider" className="scroll-mt-20">3. Choose a model provider</h2>
      <p>Promptsheon runs on Claude. Choose <code>Anthropic</code> during onboarding, paste your Anthropic API key, and keep the default model <code>claude-haiku-5-5</code>, the cheapest priced Claude model. <em>Test connection</em> sends one small request so you know the key works before it is saved.</p>
      <DocCurl
        cmd={`curl -X POST http://127.0.0.1:8080/api/bootstrap/llm \\
  -H "authorization: Bearer $PROMPTSHEON_API_KEY" \\
  -H 'content-type: application/json' \\
  -d '{"provider":"anthropic","model":"claude-haiku-5-5","apiKey":"'"$ANTHROPIC_API_KEY"'"}'`}
      />
      <p>The key is stored encrypted in the vault and loaded by <code>SettingsResolver</code> after restart; it is never returned through the API. OpenAI, AWS Bedrock and compatible endpoints can be connected the same way.</p>

      <h2>4. Author your first capability</h2>
      <p>
        Open <code>/app/editor</code> (the DAG editor), drag agents onto the canvas, wire edges, and
        press Save. The compiler produces a content-addressed manifest. From there, open a merge
        request, get a second reviewer to approve, and merge into <code>main</code>.
      </p>

      <h2>5. Run the eval gate</h2>
      <p>The browser console can create and run suites once a provider is connected. The API example below is for an authenticated deployment.</p>
      <DocCurl
        cmd={`curl -X POST http://127.0.0.1:8080/api/eval-suites \\
  -H 'authorization: Bearer $PROMPTSHEON_API_KEY' \\
  -d '{"capabilityId":"<cap>","name":"smoke","initialGraders":[{"name":"match","kind":"regex_match","weight":1,"config":{"pattern":"hello","field":"output"}}]}'`}
      />
      <p>Returns <code>{`{ suite, version: { id } }`}</code>. Promote to <code>active</code> through the release workflow.</p>

      <DocNext href="/docs/repos" label="Repositories &amp; the multi-agent DAG" />
    </DocPage>
  );
}
