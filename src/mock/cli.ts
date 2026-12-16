#!/usr/bin/env node
import { MockQsysCore } from "./mockCore.js";

const port = process.env.MOCK_QSYS_PORT ? Number(process.env.MOCK_QSYS_PORT) : 1710;
const host = process.env.MOCK_QSYS_HOST ?? "127.0.0.1";

const mock = new MockQsysCore({ injectInitialIssues: true });
mock.start(port, host).then((boundPort) => {
  console.log(`Mock Q-SYS Core listening on ${host}:${boundPort} (QRC JSON-RPC 2.0)`);
  console.log("Components: Main_Gain (OK), Amp_CXQ_4K4 (Standby), NV32H_Table (Missing), Display_Sony_BRAVIA (OK)");
});
