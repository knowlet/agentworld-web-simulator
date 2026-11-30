import type { BrowserContext } from '@playwright/test';
import { defaultSettings } from '../../ui/settings';
import { chooseAnswers } from './choices';

export function settings(overrides: Partial<ReturnType<typeof defaultSettings>> = {}) {
  return { ...defaultSettings(), apiKey: 'fixture-not-a-real-key', forceBrowser: true, ...overrides };
}
export async function seed(context: BrowserContext, overrides = {}) {
  await context.addInitScript(value => {
    localStorage.setItem('agentworld.settings.v1', JSON.stringify(value));
  }, settings(overrides));
}
export async function mockOpenRouter(context: BrowserContext) {
  const calls: Array<{ path: string; model?: string; task?: string }> = [];
  await context.route('https://openrouter.ai/**', async route => {
    const request = route.request(); const path = new URL(request.url()).pathname;
    const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization,content-type', 'Access-Control-Allow-Methods': 'POST,GET,OPTIONS' };
    if (request.method() === 'OPTIONS') { await route.fulfill({ status: 204, headers }); return; }
    if (path === '/api/v1/models') {
      await route.fulfill({ headers, json: { data: [{ id: 'ordinary/chat-model' }, { id: settings().decisionsModel }] } }); return;
    }
    const body = request.postDataJSON();
    const state = body.messages ? JSON.parse(body.messages[1].content) : body.state;
    calls.push({ path, model: body.model, task: state?.task });
    if (path === '/api/alpha/decisions') {
      if (body.model !== settings().decisionsModel) throw new Error('chat model reached native Decisions');
      await route.fulfill({ headers, json: chooseAnswers(body.questions, state) }); return;
    }
    if (path !== '/api/v1/chat/completions') throw new Error(`Unexpected provider endpoint: ${path}`);
    const document = state.task === 'page' ? {
      title: 'Fixture page', siteName: 'Fixture', summary: 'Local-only generated fixture.', imageAlt: '',
      sections: [{ heading: 'Overview', kind: 'text', body: 'Fixture overview.' }, { heading: 'Details', kind: 'text', body: 'Fixture details.' }],
      links: [1, 2, 3].map(i => ({ label: `Next ${i}`, url: `https://fixture.example/next-${i}` })),
    } : {
      results: [1, 2, 3, 4].map(i => ({ title: `Result ${i}`, url: `https://fixture.example/page-${i}`, snippet: `Detail ${i}` })),
      related: ['related fixture'],
    };
    await route.fulfill({ headers, json: { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(document) } }] } });
  });
  return calls;
}
