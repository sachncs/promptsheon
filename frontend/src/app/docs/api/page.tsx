import { DocPage, DocNext, DocCurl } from '@/components/brand/doc-page';

export const metadata = {
  title: 'API · Promptsheon',
};

export default function ApiDoc() {
  return (
    <DocPage
      title="API reference"
      subtitle="OpenAPI 3.1 document at /api/openapi.json. Protected endpoints require an organization-scoped Bearer API key."
    >
      <h2>Download</h2>
      <DocCurl cmd="curl http://127.0.0.1:8080/api/openapi.json | jq" />

      <h2>Public endpoints</h2>
      <DocCurl cmd="GET    /api/health" />
      <DocCurl cmd="GET    /api/ready" />
      <DocCurl cmd="GET    /api/openapi.json" />
      <DocCurl cmd="GET    /api/bootstrap/status" />
      <DocCurl cmd="POST   /api/bootstrap/admin" />
      <DocCurl cmd="POST   /api/bootstrap/validate-llm" />
      <DocCurl cmd="POST   /api/bootstrap/llm" />
      <p>The two provider routes are open only until the first admin exists; after that they need an admin&apos;s key.</p>

      <h2>Auth</h2>
      <DocCurl cmd="-H 'authorization: Bearer $PROMPTSHEON_API_KEY'" />

      <DocNext href="/docs/cli" label="CLI" />
    </DocPage>
  );
}
