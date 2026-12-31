import { test as base, expect, request, type APIRequestContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const composeFile = fileURLToPath(new URL('../docker-compose.yml', import.meta.url));
export const adminPassword = process.env.BROWSER_ADMIN_PASSWORD ?? 'browser-admin-local';
export const userPassword = 'BrowserUser123!';

// Only legacy course=NULL fixtures and course cleanup require SQL; tested operations use the UI/API.
export function sql(statement: string) {
  return execFileSync('docker', ['compose', '-f', composeFile, 'exec', '-T', '-e', 'MYSQL_PWD=browser-local',
    'mysql', 'mysql', '-u', 'app_user', 'buzzer', '--batch', '--skip-column-names', '-e', statement], { encoding: 'utf8' }).trim();
}

export async function login(page: Page, app: 'admin' | 'host' = 'admin', username = 'admin', password = adminPassword) {
  await page.goto(`/${app}/login`);
  await page.getByPlaceholder('Username', { exact: true }).fill(username);
  await page.getByPlaceholder('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/${app}/${app === 'admin' ? 'users' : 'home'}$`));
}

export interface World {
  tag: string;
  admin: APIRequestContext;
  course: { id: number; name: string; semester: string };
  otherCourse: { id: number; name: string; semester: string };
  gameIds: Set<number>;
  makeGame: (title: string, courseId?: number) => Promise<any>;
  makeUser: (name: string, courseId?: number) => Promise<{ id: string; username: string }>;
}

export const test = base.extend<{ world: World }>({
  world: async ({ baseURL }, use) => {
    const tag = `browser_${randomUUID().slice(0, 8)}`;
    const auth = await request.newContext({ baseURL });
    const loginResponse = await auth.post('/api/auth/login', { data: { username: 'admin', password: adminPassword } });
    expect(loginResponse.ok()).toBeTruthy();
    const { access_token: token } = await loginResponse.json();
    await auth.dispose();
    const admin = await request.newContext({ baseURL, extraHTTPHeaders: { Authorization: `Bearer ${token}` } });
    const courseIds: number[] = [];
    const gameIds = new Set<number>();
    const userIds = new Set<string>();
    async function makeCourse(suffix: string) {
      const response = await admin.post('/api/admin/courses', { data: { name: `${tag} ${suffix}`, semester: 'Browser test' } });
      expect(response.status()).toBe(201);
      const course = await response.json();
      courseIds.push(course.id);
      return course;
    }
    const course = await makeCourse('Course A');
    const otherCourse = await makeCourse('Course B');
    const world: World = {
      tag, admin, course, otherCourse, gameIds,
      async makeGame(title, courseId = course.id) {
        const response = await admin.post('/api/admin/games', { data: { title: `${tag} ${title}`, course_id: courseId } });
        expect(response.status()).toBe(201);
        const game = await response.json();
        gameIds.add(game.id);
        const question = await admin.post(`/api/admin/games/${game.id}/questions`, { data: {
          type: 'multiple_choice', grading_type: 'ACCURACY', prompt: 'Pick Blue',
          config: { options: ['Red', 'Blue'] }, answer_data: { answer_points: [0, 1] },
          time_limit_seconds: 300, points_value: 1,
        } });
        expect(question.status()).toBe(201);
        return game;
      },
      async makeUser(name, courseId) {
        const response = await admin.post('/api/admin/users', { data: {
          username: `${tag}_${name}`, display_name: name, password: userPassword,
        } });
        expect(response.status()).toBe(201);
        const user = await response.json();
        userIds.add(user.id);
        if (courseId) {
          expect((await admin.post(`/api/admin/users/${user.id}/course-access`, { data: { course_id: courseId, role: 'HOST' } })).status()).toBe(204);
        }
        return user;
      },
    };
    try {
      await use(world);
    } finally {
      // Include rooms and games created through browser forms in this test's two courses.
      const gamesResponse = await admin.get('/api/admin/games');
      expect(gamesResponse.ok()).toBeTruthy();
      for (const game of await gamesResponse.json()) {
        if (courseIds.includes(game.course_id)) gameIds.add(game.id);
      }
      const sessionsResponse = await admin.get('/api/host/sessions');
      expect(sessionsResponse.ok()).toBeTruthy();
      for (const session of await sessionsResponse.json()) {
        if (gameIds.has(session.game_id)) {
          const response = await admin.delete(`/api/game/sessions/${session.session_id}`, { params: { expected_status: session.status } });
          expect([204, 404]).toContain(response.status());
        }
      }
      for (const id of gameIds) expect([204, 404]).toContain((await admin.delete(`/api/admin/games/${id}`)).status());
      const guestsResponse = await admin.get('/api/admin/users/guests');
      expect(guestsResponse.ok()).toBeTruthy();
      for (const guest of await guestsResponse.json()) if (guest.email === `${tag}@example.com`) userIds.add(guest.id);
      for (const id of userIds) expect([204, 404]).toContain((await admin.delete(`/api/admin/users/${id}`)).status());
      sql(`DELETE FROM course_rosters WHERE course_id IN (${courseIds.join(',')}); DELETE FROM courses WHERE id IN (${courseIds.join(',')});`);
      await admin.dispose();
    }
  },
  page: async ({ page }, use) => {
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await use(page);
    expect(errors, 'Unhandled browser JavaScript errors').toEqual([]);
  },
});

export { expect };
