import { Rect } from "./shapes.ts";

if (new Rect(2, 3).perimeter() !== 10) throw new Error("wrong perimeter");
