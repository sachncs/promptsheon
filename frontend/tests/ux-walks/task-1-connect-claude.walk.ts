import { test } from '@playwright/test';
import { REPLAYED_CLAUDE_KEY } from '../e2e/helpers/claude';
import { appears, click, fill, sidebar, Walk } from './helpers/walk';

// Task 1: a new admin connects Claude as the model provider and creates a
// workspace and a project. Done when the provider shows connected and the
// project opens. Starts at /onboarding on a fresh installation. The only key
// typed is the suite's placeholder, answered by the recorded Claude replay.

test('task 1: connect Claude, create a workspace and a project', async ({ page }) => {
  const walk = new Walk(1, 'Connect Claude and create a workspace and project');
  walk.watch(page);
  try {
    walk.step('open /onboarding');
    await page.goto('/onboarding');
    const begin = page.getByRole('button', { name: 'Begin setup' });
    if (!(await appears(begin, 15_000))) {
      walk.note(`onboarding did not offer "Begin setup" (the installation already had an admin); landed on ${page.url()}`);
      walk.fail('onboarding: installation was not fresh');
      return;
    }
    await walk.scan(page, 'onboarding welcome');
    await click(walk, begin, 'Begin setup');

    // Identity step.
    const identityHeading = await page.getByRole('heading', { level: 2 }).first().textContent();
    if (identityHeading?.includes('workspace')) {
      await walk.finding(page, {
        severity: 'polish', kind: 'misleading', where: '/onboarding step 2 (Identity), heading',
        what: `The step that asks for the admin and the organisation is headed "${identityHeading}"; no workspace is created here.`,
        why: 'A newcomer expects to name a workspace on this step and later finds none exists.',
        direction: 'Head the step with what it creates: the admin and the organisation.',
      });
    }
    await fill(walk, page.getByLabel('Admin name'), 'Dana Admin', 'Admin name');
    await fill(walk, page.getByLabel('Admin email'), 'dana@acme.test', 'Admin email');
    await fill(walk, page.getByLabel('Organisation name'), 'Acme', 'Organisation name');
    await walk.scan(page, 'onboarding identity');
    await click(walk, page.getByRole('button', { name: 'Continue' }), 'Continue');

    // Provider step.
    await page.getByRole('heading', { name: /choose a model provider/i }).waitFor();
    await click(walk, page.getByRole('button', { name: /^Anthropic/ }), 'Anthropic provider card');
    await fill(walk, page.getByLabel('API key'), REPLAYED_CLAUDE_KEY, 'API key (replay placeholder)');
    const continueButton = page.getByRole('button', { name: 'Continue' });
    if (await continueButton.isDisabled()) walk.note('Continue stays disabled until "Test connection" succeeds: the test is mandatory.');
    await click(walk, page.getByRole('button', { name: 'Test connection' }), 'Test connection');
    if (!(await appears(page.getByText(/^Connected/), 20_000))) {
      await walk.finding(page, {
        severity: 'blocker', kind: 'error', where: '/onboarding step 3 (Provider), Test connection',
        what: 'Test connection did not report Connected.', why: 'Without it the admin cannot continue.',
        direction: 'Say why the probe failed and what to change.',
      });
      walk.fail('onboarding provider probe');
      return;
    }
    walk.note(`provider probe said: ${await page.getByText(/^Connected/).first().textContent()}`);
    await walk.scan(page, 'onboarding provider connected');
    await click(walk, continueButton, 'Continue');

    // Finish step.
    await page.getByRole('button', { name: /open the control plane/i }).waitFor();
    const finish = page.getByRole('heading', { level: 2 }).first();
    const finishText = (await finish.textContent()) ?? '';
    await walk.scan(page, 'onboarding finish');
    await click(walk, page.getByRole('button', { name: /open the control plane/i }), 'Open the control plane');
    await page.waitForURL(/\/app(\/|$)/);
    const noWorkspace = page.getByRole('heading', { name: 'No workspace yet' });
    if (await appears(noWorkspace, 10_000)) {
      await walk.finding(page, {
        severity: 'minor', kind: 'misleading', where: '/onboarding finish step, then /app',
        what: `Onboarding ends on "${finishText}" and the welcome promised to "land in a workspace ready to author capabilities", but the control plane then says "No workspace yet".`,
        why: 'The admin is told setup is done, then has to discover that a workspace and a project are still missing.',
        direction: 'Create the first workspace and project in onboarding, or stop calling the result a ready workspace.',
      });
    }
    await walk.scan(page, 'control plane, no workspace');

    // Workspace.
    await click(walk, page.getByRole('main').getByRole('link', { name: 'Create workspace' }), 'Create workspace (empty state)');
    await page.waitForURL(/\/app\/workspaces$/);
    await fill(walk, page.getByRole('textbox', { name: 'Name' }), 'Support', 'workspace Name');
    const orgLabel = page.getByRole('textbox', { name: 'Organisation label' });
    if (await orgLabel.isVisible()) {
      await walk.finding(page, {
        severity: 'polish', kind: 'jargon', where: '/app/workspaces, New workspace form, "Organisation label" field',
        what: 'A free-text "Organisation label" sits beside the workspace name although the admin is already signed in to an organisation; leaving it empty shows "—" in the Organisation column.',
        why: 'It is unclear whether the label must match the organisation, and what it changes.',
        direction: 'Drop the field or explain what it is for.',
      });
    }
    await walk.scan(page, 'workspaces');
    await click(walk, page.getByRole('button', { name: 'Create workspace' }), 'Create workspace');
    await page.waitForURL(/\/app\/workspaces\/[^/]+\/projects$/);
    const projectsHeading = (await page.getByRole('heading', { level: 1 }).textContent()) ?? '';
    if (!(await page.getByRole('main').getByText('Support', { exact: true }).isVisible())) {
      walk.note(`after creating the workspace the page is headed "${projectsHeading}" and never names the workspace it belongs to`);
    }

    // Project.
    await fill(walk, page.getByRole('textbox', { name: 'Name' }), 'Reviews', 'project Name');
    await click(walk, page.getByRole('button', { name: 'Create project' }), 'Create project');
    await click(walk, page.getByRole('link', { name: 'Reviews' }), 'Reviews project row');
    await page.waitForURL(/\/app\/projects\/[^/]+\/capabilities$/);
    await page.getByRole('heading', { level: 1 }).waitFor();
    const projectH1 = (await page.getByRole('heading', { level: 1 }).textContent()) ?? '';
    if (!projectH1.includes('Reviews') && !(await page.getByRole('main').getByText('Reviews').isVisible())) {
      await walk.finding(page, {
        severity: 'minor', kind: 'missing-affordance', where: '/app/projects/:id/capabilities, page header',
        what: `The project page is headed "${projectH1}" and never names the project (Reviews) or its workspace; there is no breadcrumb back to the workspace.`,
        why: 'With more than one project a person cannot tell which one they are in.',
        direction: 'Name the project and its workspace in the header, with a breadcrumb.',
      });
    }
    await walk.scan(page, 'project capabilities');

    // Can the project be found again from the navigation?
    const nav = page.getByRole('complementary', { name: 'Application navigation' });
    for (const group of ['Overview', 'Repositories', 'Build', 'Release', 'Observability', 'Quality', 'Settings']) {
      const button = nav.getByRole('button', { name: group, exact: true });
      if ((await button.getAttribute('aria-expanded')) !== 'true') await button.click();
    }
    const projectLinks = await nav.getByRole('link', { name: /^Projects$/ }).count();
    if (projectLinks === 0) {
      await walk.finding(page, {
        severity: 'minor', kind: 'missing-affordance', where: 'sidebar (all groups expanded)',
        what: 'No sidebar entry leads to projects; "Workspaces" is filed under Settings, and a project is reached only through Settings > Workspaces > workspace > project.',
        why: 'Projects hold the capabilities a person works on daily; finding them again takes four clicks through an admin section.',
        direction: 'Give workspaces and projects a place in the main navigation.',
      });
    }

    // Does the console show the provider as connected after onboarding?
    await sidebar(page, walk, 'Settings', 'Settings');
    await page.getByRole('heading', { level: 1, name: 'Settings' }).waitFor();
    const connected = await appears(page.getByRole('main').getByText(/connected/i), 3_000);
    const testButton = await page.getByRole('main').getByRole('button', { name: /test connection/i }).count();
    if (!connected) {
      await walk.finding(page, {
        severity: 'major', kind: 'missing-affordance', where: '/app/settings, Configuration (LLM provider / LLM model)',
        what: `After onboarding, nothing in the console says the provider is connected: Settings shows "LLM provider" and "LLM model" as free-text boxes with no status${testButton === 0 ? ' and no Test connection button' : ''}; the stored key appears only as a raw "vault://…" reference in "Other settings", next to an empty "llm.anthropic.api_key_ref".`,
        why: 'An admin cannot confirm Claude is still reachable, or change the key, without re-running onboarding; the raw keys look like a misconfiguration.',
        direction: 'Show a provider card with connection status, a re-test button and a replace-key action.',
      });
    }
    if (await page.getByText('Zod-validated').first().isVisible()) {
      await walk.finding(page, {
        severity: 'polish', kind: 'jargon', where: '/app/settings, Configuration description and footer',
        what: 'The settings page explains itself in implementation terms: "flows through the same Zod-validated API", "validated by Zod", and lists raw keys such as otl.sample_ratio and llm.anthropicApiKey.',
        why: 'An admin does not know or need to know the validation library; the raw keys read as internals.',
        direction: 'Describe settings in product terms and hide internal keys.',
      });
    }
    await walk.scan(page, 'settings');
    walk.note('done condition: the provider probe said Connected during onboarding and the project page opened.');
  } finally {
    walk.save();
  }
});
