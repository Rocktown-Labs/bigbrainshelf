import type { APIRoute } from "astro";
import { buildRobotsTxt, textResponse } from "../lib/seo-files";

export const prerender = false;

export const GET: APIRoute = () => textResponse(buildRobotsTxt(), "text/plain; charset=utf-8");
