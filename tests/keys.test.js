import assert from "node:assert/strict";
import test from "node:test";
import "./helpers/ts_hooks.js";

const { cueKeyAction } = await import("../frontend/session/js/keys.ts");

test("space and the forward arrows step on, the back arrows step back", () => {
    for (const key of [" ", "ArrowRight", "ArrowDown", "PageDown"]) assert.equal(cueKeyAction({ key }), "next");
    for (const key of ["ArrowLeft", "ArrowUp", "PageUp"]) assert.equal(cueKeyAction({ key }), "previous");
    assert.equal(cueKeyAction({ key: "a" }), null);
});

test("held keys, shortcuts and typing do not move the show", () => {
    assert.equal(cueKeyAction({ key: " ", repeat: true }), null);
    assert.equal(cueKeyAction({ key: "ArrowRight", ctrlKey: true }), null);
    assert.equal(cueKeyAction({ key: "ArrowRight", metaKey: true }), null);
    for (const tagName of ["INPUT", "SELECT", "TEXTAREA", "BUTTON"]) assert.equal(cueKeyAction({ key: " ", target: { tagName } }), null);
    assert.equal(cueKeyAction({ key: " ", target: { tagName: "DIV", isContentEditable: true } }), null);
    assert.equal(cueKeyAction({ key: " ", target: { tagName: "DIV" } }), "next");
});
