import assert from "node:assert";
import { describe, it } from "node:test";
import type { Component } from "../src/tui.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

class RecordingTerminal extends VirtualTerminal {
	writes: string[] = [];

	override write(data: string): void {
		this.writes.push(data);
		super.write(data);
	}
}

class MutableComponent implements Component {
	content = "initial";
	renderCount = 0;

	render(): string[] {
		this.renderCount += 1;
		return [this.content];
	}

	invalidate(): void {}
}

describe("TUI render suspension", () => {
	it("coalesces hidden render requests without rendering or writing", async () => {
		const terminal = new RecordingTerminal(40, 5);
		const component = new MutableComponent();
		const tui = new TuiMainScreen(terminal, false, "/tmp");
		tui.addChild(component);
		tui.start();
		await terminal.waitForRender();

		tui.setRenderSuspended(true);
		component.renderCount = 0;
		terminal.writes = [];
		tui.requestRender();
		tui.requestRender(true);
		tui.renderNow();
		await new Promise<void>((resolve) => setTimeout(resolve, 25));

		assert.equal(component.renderCount, 0);
		assert.deepEqual(terminal.writes, []);
		tui.stop();
	});

	it("renders pending state after resume happens while stopped", async () => {
		const terminal = new RecordingTerminal(40, 5);
		const component = new MutableComponent();
		const tui = new TuiMainScreen(terminal, false, "/tmp");
		tui.addChild(component);
		tui.start();
		await terminal.waitForRender();

		tui.setRenderSuspended(true);
		component.content = "changed while stopped";
		tui.requestRender();
		tui.stop();
		tui.setRenderSuspended(false);
		component.renderCount = 0;
		terminal.writes = [];

		tui.start();
		await terminal.waitForRender();

		assert.equal(component.renderCount, 1);
		assert.ok(terminal.getScrollBuffer().some((line) => line.includes("changed while stopped")));
		tui.stop();
	});

	it("renders current hidden state synchronously on resume", async () => {
		const terminal = new RecordingTerminal(40, 5);
		const component = new MutableComponent();
		const tui = new TuiMainScreen(terminal, false, "/tmp");
		tui.addChild(component);
		tui.start();
		await terminal.waitForRender();

		tui.setRenderSuspended(true);
		component.content = "advanced while hidden";
		tui.requestRender();
		terminal.writes = [];
		component.renderCount = 0;

		const startedAt = performance.now();
		tui.setRenderSuspended(false);
		const elapsed = performance.now() - startedAt;

		assert.equal(tui.isRenderSuspended(), false);
		assert.equal(component.renderCount, 1, "resume must render before returning");
		assert.ok(terminal.writes.length > 0, "resume must write before returning");
		assert.ok(elapsed < 100, `resume took ${elapsed}ms`);
		await terminal.flush();
		assert.ok(terminal.getScrollBuffer().some((line) => line.includes("advanced while hidden")));
		tui.stop();
	});
});
