export class PlanFormatError extends Error {
  constructor(message) {
    super(message);
    this.name = "PlanFormatError";
    this.modelFailureCode = "project_plan_invalid";
  }
}
