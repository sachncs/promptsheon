import type { Page } from '@playwright/test';
import { REPLAYED_CLAUDE_KEY, REPLAYED_CLAUDE_MODEL } from './claude';

const UNIQUE = `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

/**
 * Walks the full 4-step /onboarding flow:
 *   1. Welcome
 *   2. Admin + org
 *   3. LLM provider (Anthropic, answered by the Claude replay endpoint)
 *   4. Finish → /app
 */
export async function walkOnboarding(page: Page): Promise<void> {
  await page.goto('/onboarding');

  // The E2E web server intentionally reuses one database for the suite.
  // Once the first test completes bootstrap, onboarding restores the admin
  // session and redirects directly to the control plane. Treat that as the
  // completed form of this journey instead of trying to repeat setup.
  await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => undefined);
  if (new URL(page.url()).pathname.startsWith('/app')) return;

  // CI may start with a provider configured through the environment. The
  // product must require an existing API key in that state; the E2E harness
  // can use its dedicated recovery endpoint to establish the test session
  // without introducing a real provider credential.
  const recoveryScreen = page.getByText('Restore your browser session');
  if (await recoveryScreen.isVisible({ timeout: 5_000 }).catch(() => false)) {
    const response = await page.request.get('/api/bootstrap/admin');
    const body = (await response.json()) as {
      apiKey?: string;
      user: { id: string; email: string; name: string };
      org: { id: string; name: string };
    };
    if (!response.ok() || !body.apiKey) {
      throw new Error('E2E recovery endpoint did not return a session key');
    }
    const auth = await page.request.post('/api/auth/session', {
      headers: { Authorization: `Bearer ${body.apiKey}` },
      data: {},
    });
    if (!auth.ok()) throw new Error(`E2E browser session exchange failed: ${auth.status()}`);
    await page.evaluate((session) => {
      window.localStorage.setItem('promptsheon:session:v1', JSON.stringify(session));
    }, {
      userId: body.user.id,
      userName: body.user.name,
      userEmail: body.user.email,
      orgId: body.org.id,
      orgName: body.org.name,
      completedAt: new Date().toISOString(),
    });
    await page.goto('/app');
    await page.waitForURL(/\/app(\/|$)/, { timeout: 15_000 });
    return;
  }

  // Welcome. Another worker sharing the database may have created the admin
  // already, in which case onboarding resumes at the provider step instead.
  const beginSetup = page.getByRole('button', { name: /begin setup/i });
  const providerStep = page.getByRole('heading', { name: /choose a model provider/i });
  await beginSetup.or(providerStep).first().waitFor({ timeout: 15_000 });
  if (await beginSetup.isVisible()) await beginSetup.click();

  // Admin + org
  // A shared E2E database may already have an admin from the route-smoke
  // tier. In that case onboarding resumes directly at provider setup.
  const adminName = page.getByLabel(/admin name/i);
  if (await adminName.isVisible({ timeout: 2_000 }).catch(() => false)) {
    await adminName.fill(`E2E Admin ${UNIQUE}`);
    await page.getByLabel(/admin email/i).fill(`e2e-${UNIQUE}@promptsheon.test`);
    await page.getByLabel(/organisation name/i).fill(`E2E Org ${UNIQUE}`);
    await page.getByRole('button', { name: /continue/i }).click();
  }

  // LLM step: connect Claude the way an operator does. The backend reaches
  // Anthropic only through the replay endpoint, so the probe is answered from
  // a recorded exchange and the placeholder key never leaves the machine.
  await page.getByRole('button', { name: /^anthropic/i }).click();
  await page.getByLabel(/model name/i).fill(REPLAYED_CLAUDE_MODEL);
  await page.getByLabel(/api key/i).fill(REPLAYED_CLAUDE_KEY);

  // Test connection: the server's provider probe sends one Messages request.
  await page.getByRole('button', { name: /test connection/i }).click();

  // Wait for probe to succeed: "Connected · NNms · model" appears.
  await page.getByText(/connected/i).waitFor({ timeout: 15_000 });

  // Save → step 4
  await page.getByRole('button', { name: /continue/i }).click();

  // Finish → /app
  await page.getByRole('button', { name: /open the control plane|open dashboard/i }).click();
  await page.waitForURL(/\/app(\/|$)/, { timeout: 15_000 });
}
