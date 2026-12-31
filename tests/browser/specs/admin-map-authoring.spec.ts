import { readFile } from 'node:fs/promises';
import { test, expect, login } from './fixtures';

test('Admin creates and edits map questions, preserves images, and resolves a real revision conflict', async ({ page, world }, info) => {
  const game = await world.makeGame('Admin map authoring');
  const questionsPath = `/api/admin/games/${game.id}/questions`;
  const ranking = await world.admin.post(questionsPath, { data: {
    type: 'ranking', grading_type: 'ACCURACY', prompt: 'Order the numbers.',
    config: { items: ['One', 'Two', 'Three', 'Four'] }, answer_data: { correctOrder: [0, 1, 2, 3] },
    time_limit_seconds: 45, points_value: 1,
  } });
  expect(ranking.status()).toBe(201);

  await page.emulateMedia({ colorScheme: 'light' });
  await login(page, 'admin');
  await page.getByRole('link', { name: 'Questions', exact: true }).click();
  await page.getByLabel('Game', { exact: true }).selectOption(String(game.id));
  await expect(page).toHaveURL(new RegExp(`/admin/questions\\?game=${game.id}$`));
  await expect(page.getByRole('listitem', { name: 'Question 1', exact: true })
    .getByRole('link', { name: 'Edit in Host tools' })).toHaveAttribute('href', `/host/games/${game.id}/questions`);
  await expect(page.getByRole('button', { name: 'Edit question 2', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add ranking question' })).toBeVisible();

  async function saveMap(method: 'POST' | 'PUT', path: string, expectedStatus = 200) {
    const saving = page.waitForResponse(r => r.url().endsWith(path) && r.request().method() === method);
    await page.getByRole('button', { name: 'Save map question' }).click();
    const response = await saving;
    expect(response.status()).toBe(expectedStatus);
    const payload = response.request().postDataJSON();
    expect(payload).not.toHaveProperty('media');
    expect(payload).not.toHaveProperty('order_index');
    if (method === 'POST') expect(payload).not.toHaveProperty('expected_revision');
    else expect(payload.expected_revision).toEqual(expect.any(Number));
    return response.json();
  }

  await page.getByRole('button', { name: 'Add map question' }).click();
  await expect(page.getByLabel('Correct country')).toHaveValue('');
  await expect(page.getByLabel('Time limit (seconds)')).toHaveValue('45');
  await expect(page.getByLabel('Points value')).toHaveValue('1');
  await page.getByLabel('Prompt', { exact: true }).fill('Select Japan.');
  await page.getByRole('button', { name: 'Save map question' }).click();
  await expect(page.getByLabel('Correct country')).toBeFocused();
  await page.getByLabel('Find country').fill('jAp');
  await expect(page.getByRole('option', { name: 'France', exact: true })).toHaveCount(0);
  await page.getByLabel('Correct country').selectOption('JPN');
  await page.getByLabel('Find country').fill('France');
  await expect(page.getByLabel('Correct country')).toHaveValue('JPN');
  await page.getByLabel('Time limit (seconds)').fill('73');
  await page.getByLabel('Points value').fill('2.5');
  const created = await saveMap('POST', questionsPath, 201);
  expect(created).toMatchObject({
    type: 'map_selection', grading_type: 'ACCURACY', config: { mapVersion: 'world-v1' },
    answer_data: { correctCountryId: 'JPN' }, time_limit_seconds: 73, points_value: 2.5,
  });
  const questionPath = `${questionsPath}/${created.id}`;
  async function readMap() {
    const response = await world.admin.get(questionsPath);
    expect(response.status()).toBe(200);
    const question = (await response.json()).find((q: { id: number }) => q.id === created.id);
    expect(question).toBeTruthy();
    return question;
  }
  const edit = page.getByRole('button', { name: 'Edit question 3', exact: true });
  const form = page.getByRole('form', { name: 'Edit question 3', exact: true });
  await expect(page.getByText('Map: world-v1 · Correct country: Japan')).toBeVisible();
  await page.reload();
  await edit.click();
  await expect(form.getByLabel('Correct country')).toHaveValue('JPN');
  await expect(form.getByLabel('Time limit (seconds)')).toHaveValue('73');
  await expect(form.getByLabel('Points value')).toHaveValue('2.5');
  await form.getByRole('button', { name: 'Cancel' }).click();

  // Existing image APIs only seed attachments; every authoring action under test uses Admin UI.
  async function upload(name: string) {
    const response = await world.admin.post(`/api/host/games/${game.id}/images?display_name=${name}`, {
      data: await readFile(new URL(`../../fixtures/images/${name}`, import.meta.url)),
      headers: { 'Content-Type': 'application/octet-stream' },
    });
    expect(response.status()).toBe(201);
    return (await response.json()).id as string;
  }
  const promptImageId = await upload('shapes.png');
  const canvasImageId = await upload('landmark-clue.png');
  const attached = await world.admin.put(questionPath, { data: {
    expected_revision: created.content_revision,
    media: {
      prompt: { imageId: promptImageId, alt: 'A square and a circle' },
      canvas: { imageId: canvasImageId, alt: 'A landmark clue' },
    },
  } });
  expect(attached.status()).toBe(200);
  const originalMedia = (await attached.json()).media;
  await page.reload();
  await edit.click();
  await expect(form.getByText('Prompt image (A square and a circle) is retained on save.')).toBeVisible();
  await expect(form.getByText('Canvas clue image (A landmark clue) is retained on save.')).toBeVisible();
  await expect(form.getByRole('link', { name: 'Manage images in Host tools' }))
    .toHaveAttribute('href', `/host/games/${game.id}/questions`);
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(form).toHaveCSS('color-scheme', colorScheme);
    await page.screenshot({ path: info.outputPath(`admin-map-${colorScheme}.png`), fullPage: true });
  }
  await form.getByLabel('Prompt', { exact: true }).fill('Select France.');
  await form.getByLabel('Correct country').selectOption('FRA');
  await saveMap('PUT', questionPath);
  await expect(page.getByText('Map: world-v1 · Correct country: France')).toBeVisible();
  expect(await readMap()).toMatchObject({ prompt: 'Select France.', answer_data: { correctCountryId: 'FRA' }, media: originalMedia });

  await edit.click();
  await form.getByLabel('Grading').selectOption('COMPLETENESS');
  await expect(form.getByLabel('Correct country')).toHaveCount(0);
  await form.getByLabel('Prompt', { exact: true }).fill('Select a country.');
  await saveMap('PUT', questionPath);
  await expect(page.getByText('Map: world-v1 · Any valid country earns full points.')).toBeVisible();
  const completeness = await readMap();
  expect(completeness.grading_type).toBe('COMPLETENESS');
  expect(completeness.answer_data).toEqual({});
  expect(completeness.media).toEqual(originalMedia);
  await page.reload();
  await edit.click();
  await form.getByLabel('Grading').selectOption('ACCURACY');
  await expect(form.getByLabel('Correct country')).toHaveValue('');
  await form.getByRole('button', { name: 'Save map question' }).click();
  await expect(form.getByLabel('Correct country')).toBeFocused();
  await form.getByLabel('Correct country').selectOption('JPN');
  await saveMap('PUT', questionPath);
  await edit.click();
  await form.getByLabel('Prompt', { exact: true }).fill('My unsaved map draft');

  // A real second author advances the revision while the browser still holds its draft.
  const beforeConflict = await readMap();
  const concurrent = await world.admin.put(questionPath, { data: {
    expected_revision: beforeConflict.content_revision, prompt: 'Another author saved this prompt.',
  } });
  expect(concurrent.status()).toBe(200);
  let browserWrites = 0;
  page.on('request', request => {
    if (request.url().endsWith(questionPath) && request.method() === 'PUT') browserWrites++;
  });
  await saveMap('PUT', questionPath, 409);
  await expect(form.getByLabel('Prompt', { exact: true })).toHaveValue('My unsaved map draft');
  await expect(form.getByRole('button', { name: 'Save map question' })).toBeDisabled();
  await expect(page.getByRole('alert')).toContainText('Question changed');
  await page.getByRole('button', { name: 'Reload latest' }).click();
  await edit.click();
  await expect(form.getByLabel('Prompt', { exact: true })).toHaveValue('Another author saved this prompt.');
  await expect(form.getByRole('button', { name: 'Save map question' })).toBeEnabled();
  const finalQuestion = await readMap();
  expect(finalQuestion.prompt).toBe('Another author saved this prompt.');
  expect(finalQuestion.media).toEqual(originalMedia);
  expect(finalQuestion.content_revision).toBe(beforeConflict.content_revision + 1);
  expect(browserWrites).toBe(1);
  await expect(page).toHaveURL(new RegExp(`/admin/questions\\?game=${game.id}$`));
});
