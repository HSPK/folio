import { collaborativeLibrary } from "./collaboration-cases.mjs";
import { test, expect, chooseView, fs, path, primaryModifier, userDocumentUrl } from "./fixture.mjs";

test("collaboration benchmark: four active Source writers with visible peer carets", async ({browser}) => {
  test.skip(!process.env.FOLIO_BENCH_PEERS, "Opt-in four-browser benchmark");
  test.setTimeout(60_000);
  const tags = ["alpha:", "bravo:", "charlie:", "delta:"];
  const tail = Array.from({length: 160}, (_, i) =>
    `Paragraph ${i}. ` + "Shared paragraph with **formatting**, 中文 and 😀. ".repeat(4)).join("\n\n") + "\n";
  const content = "# Shared\n\n" + tags.join("\n\n") + "\n\n" + tail;
  const library = await collaborativeLibrary(browser, {content, source: true, participants: 4, saveDelay: 10_000});
  try {
    const {pages} = library, durations = [], expected = [...tags];
    for (const [i, p] of pages.entries()) {
      await chooseView(p, "editor");
      await p.locator(".virtual-source-editor .cm-line").filter({hasText: tags[i]}).click();
      await p.keyboard.press("End");
      await p.evaluate(() => {
        window.peerInputs = new Map();
        document.addEventListener("beforeinput", event => {
          if (event.data) window.peerInputs.set(event.data, performance.timeOrigin + performance.now());
        }, true);
      });
    }
    for (let round = 0; round < 12; round++) {
      const marks = tags.map((_, i) => `x${String(round).padStart(2, "0")}${i}z`);
      await Promise.all(pages.map(p => p.evaluate(marks => {
        const editor = document.querySelector(".virtual-source-editor .cm-content");
        window.peerDeliveries = new Promise((resolve, reject) => {
          const seen = new Map(), started = performance.now();
          const sample = () => {
            const text = editor.textContent;
            for (const mark of marks) if (!seen.has(mark) && text.includes(mark)) {
              seen.set(mark, performance.timeOrigin + performance.now());
            }
            if (seen.size === marks.length) resolve(Object.fromEntries(seen));
            else if (performance.now() - started > 10_000) reject(new Error("Missing peer edits"));
            else requestAnimationFrame(sample);
          };
          requestAnimationFrame(sample);
        });
      }, marks)));
      await Promise.all(pages.map((p, i) => p.keyboard.insertText(marks[i])));
      const times = await Promise.all(pages.map((p, i) => p.evaluate(async mark => ({
        start: window.peerInputs.get(mark), seen: await window.peerDeliveries,
      }), marks[i])));
      for (const [i, {start}] of times.entries()) {
        expect(Number.isFinite(start)).toBe(true);
        expected[i] += marks[i];
        for (const [j, {seen}] of times.entries()) if (i !== j) durations.push(seen[marks[i]] - start);
      }
    }
    for (const page of pages) await expect(page.locator(".collaboration-caret:visible")).toHaveCount(3);
    await pages[0].keyboard.press(`${primaryModifier}+s`);
    await expect.poll(() => fs.readFile(path.join(library.notes, "Shared.md"), "utf8"))
      .toBe(content.replace(tags.join("\n\n"), expected.join("\n\n")));
    durations.sort((a,b) => a-b);
    const percentile = q => durations[Math.ceil(durations.length * q) - 1];
    console.log("Four Source writers", {deliveries: durations.length, p50Ms: percentile(.5), p95Ms: percentile(.95)});
  } finally { await library.close(); }
});

test("a second writer promotes a focused native selection into a shared viewport without losing edits or scroll", async ({browser}) => {
  const content = "HEADER\n\n" + "A long paragraph with wrapping, 中文 and 😀. ".repeat(6).concat("\n\n").repeat(180) + "END";
  const library = await collaborativeLibrary(browser, {content, source: true, participants: 1, saveDelay: 10_000});
  try {
    const [alice] = library.pages, native = alice.locator("#editor");
    await expect(native).toBeVisible();
    await native.focus();
    await native.evaluate(el => {
      el.setSelectionRange(el.value.length - 2, el.value.length, "backward");
      el.scrollTop = el.scrollHeight;
    });
    const bob = await library.contexts[1].newPage();
    await bob.goto(await userDocumentUrl(bob.context(), library.url, "Shared.md"));
    await chooseView(bob, "split");
    const viewport = p => p.locator(".virtual-source-editor .cm-content");
    const lastCaret = alice.locator(".cm-line").filter({hasText: /^END$/});
    await expect(viewport(alice)).toBeFocused();
    await expect(lastCaret).toBeInViewport();
    await expect.poll(() => alice.evaluate(() => getSelection().toString())).toBe("ND");
    expect(await alice.evaluate(() => getSelection().anchorOffset > getSelection().focusOffset)).toBe(true);
    await viewport(bob).focus();
    await bob.keyboard.press(primaryModifier === "Meta" ? "Meta+ArrowUp" : "Control+Home");
    await bob.keyboard.insertText("乙");
    await expect(viewport(bob)).toContainText("乙HEADER");
    await expect(lastCaret).toBeInViewport();
    await alice.keyboard.insertText("甲");
    await bob.keyboard.press(primaryModifier === "Meta" ? "Meta+ArrowDown" : "Control+End");
    await expect(viewport(bob)).toContainText("E甲");
    await alice.keyboard.press(`${primaryModifier}+z`);
    await expect(viewport(bob)).toContainText("END");
    await bob.keyboard.press(`${primaryModifier}+s`);
    await expect.poll(() => fs.readFile(path.join(library.notes, "Shared.md"), "utf8")).toBe("乙" + content);
  } finally { await library.close(); }
});

test("concurrent same-position inserts keep each writer's caret and undo history", async ({ browser }) => {
  const library = await collaborativeLibrary(browser, {content: "StartEnd\n", routeSockets: true, saveDelay: 10_000});
  try {
    const [live, compare] = library.pages;
    await chooseView(compare, "split");
    const paragraph = live.locator(".ProseMirror p"), field = compare.locator("#editor");
    await paragraph.click();
    await paragraph.evaluate(p => getSelection().collapse(p.firstChild, 5));
    await field.focus();
    await field.evaluate(el => el.setSelectionRange(5, 5));

    // Hold only document frames until both browsers have independently edited the same base.
    const [{ socket, server }] = library.sockets;
    const outgoing = [], incoming = [];
    let hold = true;
    socket.onMessage(data => hold && typeof data !== "string" ? outgoing.push(data) : server.send(data));
    server.onMessage(data => hold && typeof data !== "string" ? incoming.push(data) : socket.send(data));
    await Promise.all([live.keyboard.insertText("甲😀"), compare.keyboard.insertText("乙🙂")]);
    await expect(paragraph).toHaveText("Start甲😀End");
    await expect(field).toHaveValue("Start乙🙂End\n");
    await expect.poll(() => outgoing.length > 0 && incoming.length > 0).toBe(true);
    hold = false;
    for (const data of outgoing) server.send(data);
    for (const data of incoming) socket.send(data);
    const merged = /^Start(?:甲😀乙🙂|乙🙂甲😀)End/;
    await expect(paragraph).toHaveText(merged);
    await expect(field).toHaveValue(merged);
    expect(await paragraph.evaluate(() => {
      const {focusNode, focusOffset} = getSelection();
      return focusNode.textContent.slice(0, focusOffset);
    })).toMatch(/甲😀$/);
    expect(await field.evaluate(el => el.value.slice(0, el.selectionEnd))).toMatch(/乙🙂$/);
    await live.keyboard.press(`${primaryModifier}+z`);
    await expect(field).toHaveValue("Start乙🙂End\n");
    await compare.keyboard.press(`${primaryModifier}+z`);
    await expect(paragraph).toHaveText("StartEnd");
    await live.keyboard.press(`${primaryModifier}+Shift+z`);
    await expect(field).toHaveValue("Start甲😀End\n");
    await compare.keyboard.press(`${primaryModifier}+Shift+z`);
    await expect(paragraph).toHaveText(merged);
    await expect(field).toHaveValue((await paragraph.textContent()) + "\n");
    await compare.keyboard.press(`${primaryModifier}+s`);
    const saved = await field.inputValue();
    await expect.poll(() => fs.readFile(path.join(library.notes, "Shared.md"), "utf8")).toBe(saved);
  } finally { await library.close(); }
});

test("viewport Source keeps Chinese composition and a concurrent edit on a narrow screen", async ({browser}) => {
  const content = "Start\n\nPeer\n\n" + "Shared paragraph 😀 中文.\n\n".repeat(1400);
  const library = await collaborativeLibrary(browser, {content, source: true});
  try {
    const [alice, bob] = library.pages;
    await alice.setViewportSize({width: 390, height: 844});
    const cm = page => page.locator(".virtual-source-editor .cm-content");
    const line = (page, text) => cm(page).locator(".cm-line").filter({hasText: text});
    await line(alice, /^Start$/).click();
    await alice.keyboard.press("End");
    const cdp = await alice.context().newCDPSession(alice);
    await cdp.send("Input.imeSetComposition", {text: "中文", selectionStart: 2, selectionEnd: 2});
    await line(bob, /^Peer$/).click();
    await bob.keyboard.press("End");
    await bob.keyboard.insertText("乙");
    await cdp.send("Input.insertText", {text: "中文"});
    for (const page of library.pages) {
      await expect(line(page, /^Start中文$/)).toBeVisible();
      await expect(line(page, /^Peer乙$/)).toBeVisible();
    }
    await alice.keyboard.insertText("!");
    await expect(line(bob, /^Start中文!$/)).toBeVisible();
    await alice.keyboard.press(`${primaryModifier}+s`);
    await expect.poll(() => fs.readFile(path.join(library.notes, "Shared.md"), "utf8"))
      .toBe(content.replace("Start", "Start中文!").replace("Peer", "Peer乙"));
  } finally { await library.close(); }
});

test("the sidebar slides a shared glyph and its remote caret together", async ({ browser }) => {
  const library = await collaborativeLibrary(browser, {content: "A😀 shared line\n"});
  try {
    const [writer, observer] = library.pages;
    await writer.locator(".ProseMirror p").click();
    await writer.keyboard.press("End");
    const glyph = observer.locator(".ProseMirror p");
    const sample = async (el, slide) => {
      const range = document.createRange();
      range.selectNodeContents(el.firstChild);
      range.collapse(false);
      const point = () => {
        const glyph = range.getBoundingClientRect();
        const peer = document.querySelector(".collaboration-caret")?.getBoundingClientRect();
        return { x: glyph.x, error: peer ? Math.max(Math.abs(peer.x - glyph.x), Math.abs(peer.y - glyph.y)) : Infinity };
      };
      if (!slide) return point().error;
      const start = point().x;
      document.getElementById("sidebar-hide").click();
      const [track] = document.getElementById("document-panes").getAnimations();
      track.pause();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const samples = [];
      for (const progress of [.25, .6, .9]) {
        track.currentTime = track.effect.getTiming().duration * progress;
        samples.push(point());
      }
      track.finish();
      return { samples, start };
    };
    await expect.poll(() => glyph.evaluate(sample, false)).toBeLessThanOrEqual(2);
    const {samples, start} = await glyph.evaluate(sample, true);
    expect(samples.every(point => point.error <= 2)).toBe(true);
    expect(samples[2].x).toBeLessThan(start - 20);
  } finally { await library.close(); }
});

test("multiple Source carets stay aligned after scrolling and rewrapping", async ({ browser }) => {
  const content = Array.from({length: 55}, (_, i) =>
    `Line ${i}: ` + "wrapped text with 中文 and emoji 😀 ".repeat(9)).join("\n");
  const library = await collaborativeLibrary(browser, {content, source: true, participants: 3});
  try {
    const [observer, ...writers] = library.pages;
    for (const width of [1240, 980]) {
      await Promise.all(library.pages.map(async page => {
        await page.setViewportSize({width, height: 800});
        await page.locator("#editor").evaluate(el => { el.scrollTop = 340; });
      }));
      const clicks = await Promise.all(writers.map(async (writer, i) => {
        const point = await writer.locator("#editor").evaluate((el, i) => {
          const r = el.getBoundingClientRect(), style = getComputedStyle(el);
          const line = parseFloat(style.lineHeight), textTop = parseFloat(style.paddingTop) - el.scrollTop;
          return {
            x: r.x + parseFloat(style.paddingLeft) + 60 + i * 75,
            y: r.y + textTop + (Math.ceil(-textTop / line) + 3.5 + 2 * i) * line,
          };
        }, i);
        await writer.mouse.click(point.x, point.y);
        return point;
      }));
      for (const [i, name] of ["bob", "writer3"].entries()) {
        const caret = observer.locator(".collaboration-caret").filter({hasText: name});
        await expect.poll(async () => {
          const r = await caret.boundingBox();
          return !!r && Math.abs(r.x - clicks[i].x) < 11 && clicks[i].y >= r.y && clicks[i].y <= r.y + r.height;
        }).toBe(true);
      }
    }
    await observer.locator("#editor").evaluate(el => { el.scrollTop = el.scrollHeight; });
    await expect(observer.locator(".collaboration-caret")).toHaveCount(0);
    await observer.locator("#editor").evaluate(el => { el.scrollTop = 340; });
    const bob = observer.locator(".collaboration-caret").filter({hasText: "bob"});
    await expect(bob).toBeVisible();
    const {x, y, height} = await bob.boundingBox();
    await observer.mouse.click(x - 35, y + height / 2);
    await observer.keyboard.insertText("abc");
    // Bob hasn't moved; only the observer's own edit shifted the relative position.
    await expect.poll(async () => (await bob.boundingBox())?.x ?? -1).toBeGreaterThan(x + 15);
    await chooseView(observer, "preview");
    await expect(observer.locator(".collaboration-caret")).toHaveCount(0);
  } finally { await library.close(); }
});

test("alternating plain edits and Markdown syntax from a peer preserve the next local edit", async ({ browser }) => {
  const original = "---\r\ntitle: Shared\r\n---\r\n\r\nAlpha\r\n\r\nOther **bold** text.\r\n\r\n> Keep _this spelling_.\r\n";
  const library = await collaborativeLibrary(browser, {content: original});
  try {
    const [live, source] = library.pages;
    await chooseView(source, "editor");
    const field = source.locator("#editor"), body = live.locator(".ProseMirror");
    const replace = async (before, after) => {
      await field.focus();
      await field.evaluate((el, before) => {
        const from = el.value.indexOf(before);
        if (from < 0) throw new Error("Missing test text");
        el.setSelectionRange(from, from + before.length);
      }, before);
      await source.keyboard.insertText(after);
    };
    await replace("Alpha", "Alpha changed");
    await expect(body.locator("p").first()).toHaveText("Alpha changed");
    await replace("Alpha changed", "## Alpha changed");
    await expect(body.locator("h2")).toHaveText("Alpha changed");
    await replace("## Alpha changed", "Back to plain");
    await expect(body.locator("p").first()).toHaveText("Back to plain");
    const other = body.locator("p").filter({hasText: "Other bold text."});
    await other.click();
    await live.keyboard.press("End");
    await live.keyboard.insertText(" Local");
    await expect(other.locator("strong")).toHaveText("bold");
    const saved = original.replace("Alpha", "Back to plain").replace("text.", "text. Local");
    await expect(field).toHaveValue(saved.replaceAll("\r\n", "\n"));
    await live.keyboard.press(`${primaryModifier}+s`);
    await expect.poll(() => fs.readFile(path.join(library.notes, "Shared.md"), "utf8")).toBe(saved);
  } finally { await library.close(); }
});
