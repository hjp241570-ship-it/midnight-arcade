import { DurableObject } from "cloudflare:workers";
import { TaskStore as TaskState } from "./task-store.mjs";

export { default } from "./index.mjs";

export class TaskStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.tasks = new TaskState(ctx, env);
  }

  fetch(request) {
    return this.tasks.fetch(request);
  }

  alarm() {
    return this.tasks.alarm();
  }
}
