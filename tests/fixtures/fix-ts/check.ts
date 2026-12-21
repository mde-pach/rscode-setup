import { shout } from "./a.ts";

if (shout("hi") !== "HI") throw new Error("shout");
