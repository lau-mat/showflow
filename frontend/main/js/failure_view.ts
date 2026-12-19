// A failure that would otherwise leave an empty page: said on the page itself. (Release builds
// have no console to look at.)
import { generateDynamic } from "/shared/js/dynamic_generator";

/** What the person (and whoever they send a screenshot to) needs to see about an error. */
export function describeFailure(error: unknown): string {
    if (error instanceof Error) return `${error.name}: ${error.message}`;
    return String(error);
}

/** Shows the failure above whatever is on the page; the first one stays, later ones are added to it. */
export function reportFailure(error: unknown): void {
    console.error(error);
    const text = describeFailure(error);
    const existing = document.getElementById("failureList");
    if (existing) {
        generateDynamic([{ type: "li", text, target: "#failureList" }], document.body);
        return;
    }
    generateDynamic([
        { type: "div", id: "failureView", classes: "failure-view", attributes: { role: "alert" }, varId: "box" },
        { type: "strong", text: "Something went wrong", target: "@box" },
        { type: "ul", id: "failureList", target: "@box", varId: "list" },
        { type: "li", text, target: "@list" }
    ], document.body);
}
