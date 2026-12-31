import { readFile } from 'node:fs/promises';
import { test, expect, login, sql, userPassword } from './fixtures';
import type { Page, TestInfo } from '@playwright/test';

async function download(page: Page, button: string, info: TestInfo, filename: string) {
  const event = page.waitForEvent('download');
  await page.getByRole('button', { name: button, exact: true }).click();
  const file = await event;
  expect(await file.failure()).toBeNull();
  const path = info.outputPath(filename);
  await file.saveAs(path);
  await info.attach(filename, { path });
  return readFile(path, 'utf8');
}

test('built navigation, course editing, host roster import and editing', async ({ page, world }, info) => {
  await login(page);
  const nav = page.getByRole('navigation', { name: 'Administration', exact: true });
  await expect(nav.getByRole('link')).toHaveText(['Users', 'Courses', 'Guests', 'Games (maintenance)']);
  await page.getByRole('link', { name: 'Player app', exact: true }).click();
  await expect(page).toHaveURL(/\/player\/join$/);
  await expect(page.getByPlaceholder('XXXXXX')).toBeVisible();
  await page.goto('/admin/courses');
  await page.getByRole('button', { name: `Edit ${world.course.name}`, exact: true }).click();
  const renamed = `${world.course.name} edited`;
  await page.getByPlaceholder('Course name', { exact: true }).fill(renamed);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  // Find the row by content, not styling classes: the innermost element holding both the name
  // and a Roster link (ancestors match too, and come first in document order).
  const row = page.locator('div')
    .filter({ has: page.getByText(renamed, { exact: true }) })
    .filter({ has: page.getByRole('link', { name: 'Roster', exact: true }) })
    .last();
  await row.getByRole('link', { name: 'Roster', exact: true }).click();
  await expect(page).toHaveURL(`/host/courses/${world.course.id}/roster`);
  await page.locator('input[type=file]').setInputFiles({ name: 'roster.csv', mimeType: 'text/csv',
    buffer: Buffer.from('netid,full_name,email\nbrowsertester,Browser Student,browser@example.com\n') });
  await page.getByLabel('NetID column', { exact: true }).selectOption('netid');
  await page.getByLabel('Full name column', { exact: true }).selectOption('full_name');
  await page.getByLabel('Email column', { exact: true }).selectOption('email');
  await page.getByRole('button', { name: 'Import 1 row', exact: true }).click();
  await expect(page.getByText(/Import complete/)).toBeVisible();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('textbox', { name: 'Full name', exact: true }).fill('Browser Student Edited');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Browser Student Edited', { exact: true })).toBeVisible();
  const roster = await world.admin.get(`/api/host/courses/${world.course.id}/roster`);
  expect((await roster.json())[0].full_name).toBe('Browser Student Edited');
  await page.screenshot({ path: info.outputPath('roster.png'), fullPage: true });
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.goto('/admin/');
  await expect(page).toHaveURL(/\/admin\/login$/);
});

test('legacy assignment, archive maintenance and native delete cancellation', async ({ page, world }, info) => {
  const legacy = await world.makeGame('Legacy');
  const archived = await world.makeGame('Archive');
  sql(`UPDATE games SET course_id = NULL WHERE id = ${legacy.id};`);
  expect((await world.admin.post(`/api/host/games/${archived.id}/archive`)).ok()).toBeTruthy();
  await login(page);
  await page.getByRole('link', { name: 'Games (maintenance)', exact: true }).click();
  const select = page.getByLabel(`Course for ${legacy.title}`, { exact: true });
  await expect(page.getByRole('button', { name: 'Assign course', exact: true })).toBeDisabled();
  await select.selectOption(String(world.course.id));
  await page.getByRole('button', { name: 'Assign course', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Course assigned' })).toBeVisible();
  await expect(select).toHaveCount(0);
  expect((await (await world.admin.get(`/api/admin/games/${legacy.id}`)).json()).course_id).toBe(world.course.id);
  await page.getByRole('button', { name: 'Unarchive', exact: true }).click();
  await expect(page.getByText('No archived games.', { exact: true })).toBeVisible();
  expect((await (await world.admin.get(`/api/admin/games/${archived.id}`)).json()).archived_at).toBeNull();
  expect((await world.admin.post(`/api/host/games/${archived.id}/archive`)).ok()).toBeTruthy();
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Delete permanently', exact: true })).toBeEnabled();
  await page.screenshot({ path: info.outputPath('maintenance.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  let message = '';
  page.once('dialog', async dialog => { message = dialog.message(); await dialog.dismiss(); });
  await page.getByRole('button', { name: 'Delete permanently', exact: true }).click();
  await expect.poll(() => message).toContain('This deletes 0 sessions and all their scores');
  await expect(page.getByRole('button', { name: 'Delete permanently', exact: true })).toBeEnabled();
  expect((await world.admin.get(`/api/admin/games/${archived.id}`)).status()).toBe(200);
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Delete permanently', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'permanently deleted' })).toBeVisible();
  expect((await world.admin.get(`/api/admin/games/${archived.id}`)).status()).toBe(404);
});

test('real permission denials block admin maintenance and cross-course host actions', async ({ page, world }, info) => {
  const host = await world.makeUser('host', world.course.id);
  const foreign = await world.makeGame('Foreign game', world.otherCourse.id);
  await login(page, 'admin', host.username, userPassword);
  await page.getByRole('link', { name: 'Games (maintenance)', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('Admin access required');
  await expect(page.getByRole('button', { name: /Assign course|Unarchive|Delete permanently/ })).toHaveCount(0);
  await page.getByRole('link', { name: 'Host tools', exact: true }).first().click();
  await expect(page).toHaveURL(/\/host\/home$/);
  await expect(page.getByLabel('Course', { exact: true }).locator('option')).toHaveText(['Select a course…', `${world.course.name} — ${world.course.semester}`]);
  await page.goto(`/host/games/${foreign.id}/questions`);
  await expect(page.getByText(/You do not have HOST access/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add Question', exact: true })).toBeDisabled();
  await page.goto(`/host/courses/${world.otherCourse.id}/roster`);
  await expect(page.getByRole('alert')).toContainText('HOST access');
  await expect(page.getByRole('button', { name: 'Upload CSV', exact: true })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('denied-roster.png'), fullPage: true });
});

test('live browser game: stale confirmations, downloads, played locks and scored-game maintenance', async ({ page, context, browser, world }, info) => {
  const game = await world.makeGame('Live quiz');
  await login(page);
  await page.getByRole('link', { name: 'Host tools', exact: true }).click();
  await page.getByLabel('Course', { exact: true }).selectOption(String(world.course.id));
  await page.getByLabel('Quiz', { exact: true }).selectOption(String(game.id));
  await page.getByRole('checkbox', { name: /Allow guests/ }).check();
  const created = page.waitForResponse(r => r.url().endsWith('/api/game/rooms') && r.request().method() === 'POST');
  await page.getByRole('button', { name: 'Create Room', exact: true }).click();
  const { room_code: code, session_id: sid } = await (await created).json();
  await expect(page).toHaveURL(`/host/game/${code}/lobby`);

  const sessions = await context.newPage();
  const home = await context.newPage();
  await sessions.goto('/host/sessions');
  await sessions.getByLabel('Filter by course').selectOption(String(world.course.id));
  await sessions.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(sessions.getByRole('dialog')).toBeVisible();
  await expect(sessions.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await expect(sessions.getByRole('textbox', { name: 'Room code confirmation' })).toHaveCount(0);
  await home.goto('/host/home');
  await home.getByRole('button', { name: 'Delete', exact: true }).click();

  const playerContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const player = await playerContext.newPage();
  const playerErrors: string[] = [];
  player.on('pageerror', error => playerErrors.push(error.message));
  try {
    await player.goto(new URL(`/player/join?code=${code}`, page.url()).href);
    await player.getByPlaceholder('Your name').fill('Browser Player');
    await player.getByPlaceholder('you@example.com').fill(`${world.tag}@example.com`);
    await player.getByRole('button', { name: 'Join Game', exact: true }).click();
    await expect(player).toHaveURL(new RegExp(`/player/game/${code}/lobby$`));
    await expect(page.getByText('1 player joined', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Start Game', exact: true }).click();
    await expect(page).toHaveURL(`/host/game/${code}/question`);
    await player.getByRole('button', { name: /Blue/ }).click();
    await expect(player.getByText('Answer locked in!', { exact: true })).toBeVisible();
    await expect(page.getByText('All answered!', { exact: true })).toBeVisible();

    const staleDelete = sessions.waitForResponse(r => r.request().method() === 'DELETE' && r.url().includes(`/sessions/${sid}`));
    await sessions.getByRole('button', { name: 'Delete session', exact: true }).click();
    expect((await staleDelete).status()).toBe(409);
    await expect(sessions.getByRole('dialog')).toHaveCount(0);
    await expect(sessions.getByRole('alert')).toContainText('LOBBY to IN_PROGRESS');
    const staleHome = home.waitForResponse(r => r.request().method() === 'DELETE' && r.url().includes(`/sessions/${sid}`));
    await home.getByRole('button', { name: 'Confirm', exact: true }).click();
    expect((await staleHome).status()).toBe(409);
    await expect(home.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0);
    await expect(home.getByRole('button', { name: 'Rejoin', exact: true })).toBeVisible();

    await sessions.getByRole('button', { name: 'Delete', exact: true }).click();
    const dialog = sessions.getByRole('dialog');
    await expect(dialog.getByText(/does not notify connected players or stop the game/)).toBeVisible();
    const confirmation = dialog.getByRole('textbox', { name: 'Room code confirmation' });
    await confirmation.fill(`${code} `);
    await expect(dialog.getByRole('button', { name: 'Delete session', exact: true })).toBeDisabled();
    await confirmation.fill(code);
    await expect(dialog.getByRole('button', { name: 'Delete session', exact: true })).toBeEnabled();
    const backup = await download(sessions, 'Download scores (CSV)', info, 'running-scores.csv');
    expect(backup).toContain('Browser Player,1.0,1.0');
    await sessions.screenshot({ path: info.outputPath('strong-confirmation.png'), fullPage: true });
    await sessions.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await page.getByRole('button', { name: 'Show Results', exact: true }).click();
    await page.getByRole('button', { name: 'Show Final Results', exact: true }).click();
    await expect(page).toHaveURL(`/host/game/${code}/gameover`);
    expect(await download(page, 'Download scores (CSV)', info, 'completed-scores.csv')).toContain('Browser Player,1.0,1.0');
    expect(await download(page, 'Download summary (HTML)', info, 'report.html')).toContain('Pick Blue');
    await page.screenshot({ path: info.outputPath('game-over.png'), fullPage: true });
    expect(playerErrors).toEqual([]);
  } finally {
    await playerContext.close();
    await sessions.close();
    await home.close();
  }

  await page.goto(`/host/games/${game.id}/questions`);
  await expect(page.getByText(/This game has been played and is locked/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add Question', exact: true })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeDisabled();
  await page.goto('/host/games');
  await page.getByLabel('Filter by course').selectOption(String(world.course.id));
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(page.getByText('Archived games (1)', { exact: true })).toBeVisible();
  await page.goto('/admin/games');
  await page.getByRole('button', { name: 'Unarchive', exact: true }).click();
  await expect(page.getByText('No archived games.', { exact: true })).toBeVisible();
  await page.goto(`/host/games/${game.id}/questions`);
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeDisabled();
  await expect(page.getByText(/This game has been played and is locked/)).toBeVisible();
  expect((await world.admin.post(`/api/host/games/${game.id}/archive`)).ok()).toBeTruthy();
  await page.goto('/admin/games');
  let warning = '';
  page.once('dialog', async dialog => { warning = dialog.message(); await dialog.dismiss(); });
  await page.getByRole('button', { name: 'Delete permanently', exact: true }).click();
  await expect.poll(() => warning).toContain('This deletes 1 sessions and all their scores');
  expect((await world.admin.get(`/api/host/sessions/${sid}/export?format=raw`)).status()).toBe(200);
  await expect(page.getByRole('button', { name: 'Delete permanently', exact: true })).toBeEnabled();
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Delete permanently', exact: true }).click();
  await expect(page.getByRole('status').filter({ hasText: 'permanently deleted' })).toBeVisible();
  expect((await world.admin.get(`/api/admin/games/${game.id}`)).status()).toBe(404);
  expect((await world.admin.get(`/api/host/sessions/${sid}/export?format=raw`)).status()).toBe(404);
  expect(sql(`SELECT COUNT(*) FROM session_scores WHERE session_id = '${sid}'`)).toBe('0');
});
