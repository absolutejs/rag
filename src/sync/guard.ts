import { AsyncLocalStorage } from "node:async_hooks";

type Guard = (step: string) => Promise<void>;
const context = new AsyncLocalStorage<Guard>();
export const withSyncGuard = <T>(guard: Guard, work: () => T) =>
  context.run(guard, work);
export const guardSync = async (step: string) => {
  await context.getStore()?.(step);
};
