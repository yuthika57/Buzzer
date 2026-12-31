import { beforeEach, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { api, ApiError } from "../src/lib/api";
import ImageLibrary from "../src/components/images/ImageLibrary";
import ImagePreview from "../src/components/images/ImagePreview";
import QuestionEditorPage from "../src/pages/QuestionEditorPage";
import type { GameImage } from "../src/types/management";

vi.mock("../src/lib/api", async (original) => ({
  ...(await original<typeof import("../src/lib/api")>()),
  api: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
    postBytes: vi.fn(),
    getBlob: vi.fn(),
  },
}));

const image: GameImage = {
  id: "clue",
  displayName: "clue.png",
  mimeType: "image/webp",
  width: 80,
  height: 60,
  byteSize: 1024,
  createdAt: "2026-10-03",
  usage: [],
};
const attachment = {
  imageId: "clue",
  alt: "A red rectangle",
  width: 80,
  height: 60,
  byteSize: 1024,
};
const game = {
  id: 3,
  title: "Visual quiz",
  is_played: false,
  is_live: false,
  archived_at: null,
};
const question = {
  id: 5,
  type: "multiple_choice",
  grading_type: "ACCURACY",
  prompt: "Pick red",
  config: { options: ["Red", "Blue", "Green"] },
  answer_data: { answer_points: [3, 0, 1] },
  points_value: 3,
  time_limit_seconds: 30,
  order_index: 0,
  content_revision: 4,
  media: {
    prompt: attachment,
    options: { "0": { ...attachment, showText: false } },
  },
};

beforeEach(() => {
  vi.resetAllMocks();
  let nextUrl = 0;
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: vi.fn(() => `blob:test-${++nextUrl}`),
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    value: vi.fn(),
  });
  vi.mocked(api.getBlob).mockResolvedValue(
    new Blob(["webp"], { type: "image/webp" }),
  );
  vi.mocked(api.get).mockImplementation(async (path) => {
    if (path.includes("/images?")) return { items: [image], total: 1 };
    if (path.endsWith("/questions")) return [question];
    if (path === "/host/games/3") return game;
    throw new Error(`Unexpected GET ${path}`);
  });
});

function editor() {
  return render(
    <MemoryRouter
      initialEntries={["/games/3/questions"]}
      future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
    >
      <Routes>
        <Route
          path="/games/:gameId/questions"
          element={<QuestionEditorPage />}
        />
      </Routes>
    </MemoryRouter>,
  );
}

it.each(["multiple_choice", "multi_select"])(
  "moves and removes %s labels, points and image bindings together",
  async (type) => {
    vi.mocked(api.get).mockImplementation(async (path) =>
      path.endsWith("/questions") ? [{ ...question, type }] : game,
    );
    const user = userEvent.setup();
    editor();
    await user.click(
      await screen.findByRole("button", { name: "Edit", exact: true }),
    );
    await user.click(
      screen.getByRole("button", { name: "Move option 1 down" }),
    );
    expect(screen.getByLabelText("Option 2", { exact: true })).toHaveProperty(
      "value",
      "Red",
    );
    expect(screen.getByLabelText("Option 2 points")).toHaveProperty(
      "value",
      "3",
    );
    expect(
      screen.getByLabelText("Alternative text — Option 2 image"),
    ).toHaveProperty("value", "A red rectangle");
    await user.click(
      screen.getAllByRole("button", { name: "Remove answer", exact: true })[0],
    );
    await user.click(screen.getByRole("button", { name: "Save Question" }));
    expect(api.put).toHaveBeenCalledWith(
      "/host/games/3/questions/5",
      expect.objectContaining({
        config: { options: ["Red", "Green"] },
        answer_data: { answer_points: [3, 1] },
        expected_revision: 4,
        media: {
          prompt: { imageId: "clue", alt: "A red rectangle" },
          options: {
            "0": { imageId: "clue", alt: "A red rectangle", showText: false },
          },
        },
      }),
    );
  },
);

it("preserves the entire draft and its revision on 409 until an explicit reload", async () => {
  let latest = question;
  vi.mocked(api.get).mockImplementation(async (path) =>
    path.endsWith("/questions") ? [latest] : game,
  );
  vi.mocked(api.put)
    .mockRejectedValueOnce(
      new ApiError(409, "Question changed. Reload before saving."),
    )
    .mockResolvedValue({});
  const user = userEvent.setup();
  editor();
  await user.click(
    await screen.findByRole("button", { name: "Edit", exact: true }),
  );
  await user.clear(screen.getByLabelText("Prompt"));
  await user.type(screen.getByLabelText("Prompt"), "My unsaved draft");
  await user.clear(screen.getByLabelText("Alternative text — Prompt image"));
  await user.type(
    screen.getByLabelText("Alternative text — Prompt image"),
    "My draft alt",
  );
  latest = { ...question, prompt: "Co-host version", content_revision: 5 };
  await user.click(screen.getByRole("button", { name: "Save Question" }));
  await screen.findByRole("alert");
  expect(screen.getByLabelText("Prompt")).toHaveProperty(
    "value",
    "My unsaved draft",
  );
  expect(
    screen.getByLabelText("Alternative text — Prompt image"),
  ).toHaveProperty("value", "My draft alt");
  expect(screen.getByRole("button", { name: "Save Question" })).toHaveProperty(
    "disabled",
    true,
  );
  expect(api.get).toHaveBeenCalledTimes(3); // initial game/questions and lock refresh only
  expect(api.put).toHaveBeenLastCalledWith(
    "/host/games/3/questions/5",
    expect.objectContaining({ expected_revision: 4 }),
  );
  await user.click(screen.getByRole("button", { name: "Save Question" }));
  expect(api.put).toHaveBeenCalledTimes(1);
  await user.click(
    screen.getByRole("button", { name: "Reload latest (discard draft)" }),
  );
  await waitFor(() =>
    expect(screen.getByLabelText("Prompt")).toHaveProperty(
      "value",
      "Co-host version",
    ),
  );
  expect(
    screen.getByLabelText("Alternative text — Prompt image"),
  ).toHaveProperty("value", "A red rectangle");
  await user.click(screen.getByRole("button", { name: "Save Question" }));
  expect(api.put).toHaveBeenLastCalledWith(
    "/host/games/3/questions/5",
    expect.objectContaining({
      expected_revision: 5,
      prompt: "Co-host version",
    }),
  );
});

it("keeps nonempty labels for image-only options and requires meaningful alt text", async () => {
  const user = userEvent.setup();
  editor();
  await user.click(
    await screen.findByRole("button", { name: "Edit", exact: true }),
  );
  await user.clear(screen.getByLabelText("Option 1", { exact: true }));
  await user.type(screen.getByLabelText("Option 1", { exact: true }), "   ");
  await user.click(screen.getByRole("button", { name: "Save Question" }));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "nonempty text label",
  );
  expect(api.put).not.toHaveBeenCalled();
  await user.type(screen.getByLabelText("Option 1", { exact: true }), "Red");
  await user.clear(screen.getByLabelText("Alternative text — Prompt image"));
  await user.type(
    screen.getByLabelText("Alternative text — Prompt image"),
    "   ",
  );
  await user.click(screen.getByRole("button", { name: "Save Question" }));
  expect(screen.getByRole("alert").textContent).toContain("alternative text");
  expect(api.put).not.toHaveBeenCalled();
});

it("replaces only the chosen occurrence and removal clears bindings without deleting library assets", async () => {
  vi.mocked(api.get).mockImplementation(async (path) =>
    path.includes("/images?")
      ? { items: [{ ...image, id: "new", displayName: "new.png" }] }
      : path.endsWith("/questions")
        ? [question]
        : game,
  );
  const user = userEvent.setup();
  editor();
  await user.click(
    await screen.findByRole("button", { name: "Edit", exact: true }),
  );
  await user.click(
    screen.getByRole("button", { name: "Replace prompt image" }),
  );
  await user.click(
    await screen.findByRole("button", { name: "Choose new.png" }),
  );
  await user.click(
    screen.getByRole("button", { name: "Remove option 1 image" }),
  );
  await user.click(screen.getByRole("button", { name: "Save Question" }));
  expect(api.put).toHaveBeenCalledWith(
    "/host/games/3/questions/5",
    expect.objectContaining({
      expected_revision: 4,
      media: { prompt: { imageId: "new", alt: "A red rectangle" } },
    }),
  );
  expect(api.delete).not.toHaveBeenCalled();
});

it("clears the last attachment explicitly and excludes unsupported slots after changing type", async () => {
  const user = userEvent.setup();
  editor();
  await user.click(
    await screen.findByRole("button", { name: "Edit", exact: true }),
  );
  await user.selectOptions(
    screen.getByLabelText("Question type"),
    "true_false",
  );
  await user.click(screen.getByRole("button", { name: "Remove prompt image" }));
  await user.click(screen.getByRole("button", { name: "Save Question" }));
  expect(api.put).toHaveBeenCalledWith(
    "/host/games/3/questions/5",
    expect.objectContaining({
      type: "true_false",
      media: {},
      expected_revision: 4,
    }),
  );
});

it("edits map canvas and prompt descriptions independently", async () => {
  vi.mocked(api.get).mockImplementation(async (path) =>
    path.endsWith("/questions")
      ? [
          {
            ...question,
            type: "map_selection",
            config: { mapVersion: "world-v1" },
            answer_data: { correctCountryId: "FRA" },
            media: {
              prompt: attachment,
              canvas: { ...attachment, alt: "An iron tower" },
            },
          },
        ]
      : game,
  );
  const user = userEvent.setup();
  editor();
  await user.click(
    await screen.findByRole("button", { name: "Edit", exact: true }),
  );
  await user.clear(
    screen.getByLabelText("Alternative text — Canvas clue image"),
  );
  await user.type(
    screen.getByLabelText("Alternative text — Canvas clue image"),
    "  A lattice tower  ",
  );
  await user.click(screen.getByRole("button", { name: "Save Question" }));
  expect(api.put).toHaveBeenCalledWith(
    "/host/games/3/questions/5",
    expect.objectContaining({
      config: { mapVersion: "world-v1" },
      answer_data: { correctCountryId: "FRA" },
      media: {
        prompt: { imageId: "clue", alt: "A red rectangle" },
        canvas: { imageId: "clue", alt: "A lattice tower" },
      },
    }),
  );
});

it("leaves an upload unused when the author cancels a new question", async () => {
  vi.mocked(api.postBytes).mockResolvedValue(image);
  const user = userEvent.setup();
  editor();
  await user.click(await screen.findByRole("button", { name: "Add Question" }));
  await user.click(
    screen.getByRole("button", { name: "Choose or upload prompt image" }),
  );
  const file = new File(["png"], "new.png", { type: "image/png" });
  await user.upload(await screen.findByLabelText("Upload image"), file);
  await screen.findByLabelText("Alternative text — Prompt image");
  expect(api.postBytes).toHaveBeenCalledWith(
    "/host/games/3/images?display_name=new.png",
    file,
  );
  await user.click(screen.getByRole("button", { name: "Cancel", exact: true }));
  expect(api.post).not.toHaveBeenCalled();
  expect(api.delete).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Images", exact: true }));
  expect(await screen.findByText("Unused", { exact: true })).toBeTruthy();
});

it.each(["played", "archived", "live"])(
  "keeps %s image views available with mutations disabled",
  async (state) => {
    vi.mocked(api.get).mockImplementation(async (path) =>
      path.includes("/images?")
        ? { items: [image] }
        : path.endsWith("/questions")
          ? [question]
          : {
              ...game,
              is_played: state === "played",
              is_live: state === "live",
              live_room_code: "ABC234",
              archived_at: state === "archived" ? "2026-10-03" : null,
            },
    );
    const user = userEvent.setup();
    editor();
    await user.click(await screen.findByText("View attached images (2)"));
    await screen.findAllByRole("img");
    expect(
      screen.getByRole("button", { name: "Edit", exact: true }),
    ).toHaveProperty("disabled", true);
    await user.click(
      screen.getByRole("button", { name: "Images", exact: true }),
    );
    await screen.findByText("clue.png");
    expect(screen.getByLabelText("Upload image")).toHaveProperty(
      "disabled",
      true,
    );
    expect(
      screen.getByRole("button", { name: "Delete clue.png" }),
    ).toHaveProperty("disabled", true);
    await user.click(screen.getByRole("button", { name: "Preview clue.png" }));
    await waitFor(() =>
      expect(
        within(screen.getByRole("dialog")).getByRole("img"),
      ).toHaveProperty("alt", "clue.png"),
    );
  },
);

it("retains the draft but disables editing after permission is lost", async () => {
  const user = userEvent.setup();
  editor();
  await user.click(
    await screen.findByRole("button", { name: "Edit", exact: true }),
  );
  await user.type(screen.getByLabelText("Prompt"), " unsaved");
  vi.mocked(api.put).mockRejectedValue(
    new ApiError(403, "HOST access removed"),
  );
  vi.mocked(api.get).mockRejectedValue(
    new ApiError(403, "HOST access removed"),
  );
  await user.click(screen.getByRole("button", { name: "Save Question" }));
  await screen.findByRole("alert");
  expect(screen.getByLabelText("Prompt")).toHaveProperty(
    "value",
    "Pick red unsaved",
  );
  expect(screen.getByLabelText("Prompt").closest("fieldset")).toHaveProperty(
    "disabled",
    true,
  );
  expect(screen.getByRole("button", { name: "Save Question" })).toHaveProperty(
    "disabled",
    true,
  );
  expect(screen.queryAllByRole("img")).toHaveLength(0);
  expect(URL.revokeObjectURL).toHaveBeenCalled();
});

it("releases old image bytes when the account changes in another tab", async () => {
  localStorage.setItem("token", "first-host");
  render(<ImagePreview gameId={3} imageId="clue" alt="A square" />);
  await screen.findByRole("img");
  vi.mocked(api.getBlob).mockRejectedValue(
    new ApiError(403, "Course access denied"),
  );
  await act(async () => {
    localStorage.setItem("token", "different-host");
    window.dispatchEvent(
      new StorageEvent("storage", { key: "token", newValue: "different-host" }),
    );
  });
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Image access denied",
  );
  expect(screen.queryByRole("img")).toBeNull();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:test-1");
});

it("shows usage, filters unused metadata, and refreshes a delete conflict without retrying", async () => {
  const used = {
    ...image,
    id: "used",
    displayName: "used.png",
    usage: [{ questionId: 5, questionNumber: 1, slot: "option:1" }],
  };
  vi.mocked(api.get)
    .mockResolvedValueOnce({ items: [image, used] })
    .mockResolvedValue({ items: [used, { ...image, usage: used.usage }] });
  vi.mocked(api.delete).mockRejectedValue(
    new ApiError(409, "Image is now attached to a question"),
  );
  const onError = vi.fn();
  const user = userEvent.setup();
  render(
    <ImageLibrary
      gameId={3}
      readOnly={false}
      onClose={vi.fn()}
      onMutationError={onError}
    />,
  );
  await screen.findByText("Question 1 · Option 2");
  expect(
    screen.getByRole("button", { name: "Delete used.png" }),
  ).toHaveProperty("disabled", true);
  expect(api.getBlob).not.toHaveBeenCalled();
  await user.click(screen.getByLabelText("Unused only"));
  expect(screen.queryByText("used.png")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Delete clue.png" }));
  expect(api.delete).not.toHaveBeenCalled();
  await user.click(
    screen.getByRole("button", { name: "Delete image permanently" }),
  );
  await screen.findByText("No unused images.");
  expect(api.delete).toHaveBeenCalledTimes(1);
  expect(onError).toHaveBeenCalledTimes(1);
});

it("rejects oversized uploads locally and permits closing after a fieldset lock", async () => {
  const user = userEvent.setup();
  const close = vi.fn();
  const view = render(
    <fieldset disabled>
      <ImageLibrary
        gameId={3}
        readOnly={false}
        onClose={close}
        onMutationError={vi.fn()}
      />
    </fieldset>,
  );
  await screen.findByText("clue.png");
  const file = new File([new Uint8Array(5 * 1024 * 1024 + 1)], "large.png", {
    type: "image/png",
  });
  await user.upload(screen.getByLabelText("Upload image"), file);
  expect((await screen.findByRole("alert")).textContent).toContain("5 MiB");
  expect(api.postBytes).not.toHaveBeenCalled();
  view.rerender(
    <fieldset disabled>
      <ImageLibrary
        gameId={3}
        readOnly
        onClose={close}
        onMutationError={vi.fn()}
      />
    </fieldset>,
  );
  await user.click(screen.getByRole("button", { name: "Close image library" }));
  expect(close).toHaveBeenCalledOnce();
});

it("aborts obsolete previews, ignores late responses, and revokes each owned Blob URL", async () => {
  let finish!: (blob: Blob) => void;
  vi.mocked(api.getBlob).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const view = render(<ImagePreview gameId={3} imageId="old" alt="Old clue" />);
  await waitFor(() => expect(api.getBlob).toHaveBeenCalledOnce());
  const signal = vi.mocked(api.getBlob).mock.calls[0][1];
  view.rerender(<ImagePreview gameId={3} imageId="new" alt="New clue" />);
  const img = await screen.findByRole("img");
  expect(signal.aborted).toBe(true);
  expect(img).toHaveProperty("alt", "New clue");
  await act(async () => finish(new Blob(["old"])));
  expect(URL.createObjectURL).toHaveBeenCalledOnce();
  view.unmount();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:test-1");
});

it("bounds concurrent preview fetches and handles failures locally with an explicit retry", async () => {
  const pending: ((blob: Blob) => void)[] = [];
  vi.mocked(api.getBlob).mockImplementation(
    (_path, signal) =>
      new Promise((resolve, reject) => {
        pending.push(resolve);
        signal.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      }),
  );
  const view = render(
    <>
      {[1, 2, 3, 4].map((id) => (
        <ImagePreview
          key={id}
          gameId={3}
          imageId={String(id)}
          alt={`Clue ${id}`}
        />
      ))}
    </>,
  );
  await waitFor(() => expect(api.getBlob).toHaveBeenCalledTimes(3));
  await act(async () => pending[0](new Blob(["image"])));
  await waitFor(() => expect(api.getBlob).toHaveBeenCalledTimes(4));
  view.unmount();
  await act(async () => {});
  vi.mocked(api.getBlob)
    .mockRejectedValueOnce(new ApiError(503, "Decoder unavailable"))
    .mockResolvedValue(new Blob(["image"]));
  render(<ImagePreview gameId={3} imageId="retry" alt="A triangle" />);
  expect((await screen.findByRole("alert")).textContent).toContain(
    "temporarily unavailable",
  );
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Retry image" }));
  await screen.findByRole("img", { name: "A triangle" });
  expect(screen.queryByRole("alert")).toBeNull();
});
