import { Router, type IRouter, type Request } from "express";
import type { DatabaseService } from "@ducki/database";
import { createApiError, createApiResponse } from "@ducki/shared";
import { disableRemoteAccess, enableRemoteAccess, reconcileRemoteAccess, remoteAccessStatus } from "../lib/remote-access.js";

export { reconcileRemoteAccess };

export const remoteAccessRouter: IRouter = Router();

const db = (req: Request) => req.app.locals["db"] as DatabaseService;
const serverPort = (req: Request) => req.app.locals["serverPort"] as number | undefined;

remoteAccessRouter.get("/", async (req, res, next) => {
  try {
    res.json(createApiResponse(await remoteAccessStatus(db(req), serverPort(req))));
  } catch (error) { next(error); }
});

remoteAccessRouter.post("/enable", async (req, res, next) => {
  try {
    const port = serverPort(req);
    if (port === undefined) { res.status(503).json(createApiError("Server startet noch")); return; }
    const body = (req.body ?? {}) as { httpsPort?: unknown; replace?: unknown };
    const httpsPort = body.httpsPort !== undefined ? Number(body.httpsPort) : undefined;
    res.json(createApiResponse(await enableRemoteAccess(db(req), port, { httpsPort, replace: body.replace === true })));
  } catch (error) { next(error); }
});

remoteAccessRouter.post("/disable", async (req, res, next) => {
  try {
    res.json(createApiResponse(await disableRemoteAccess(db(req), serverPort(req))));
  } catch (error) { next(error); }
});
