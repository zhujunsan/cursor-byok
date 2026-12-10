// Qoder CLI protocol behavior is derived from zen1f/qoxy (MIT, see QOXY-LICENSE).
import { defineProviderPlugin } from "cursor-byok:plugin";
import { RESOURCE_TYPE } from "./account.ts";
import { qoderCnOAuth, qoderIntlOAuth } from "./oauth.ts";
import { qoderProvider } from "./provider.ts";
import { credentialImport, presentAccount, refreshAccount, removeAccount } from "./resources.ts";

export default defineProviderPlugin({
  providers: [qoderProvider],
  resources: [{
    type: RESOURCE_TYPE,
    displayName: { "en-US": "Qoder accounts", "zh-CN": "Qoder 账号" },
    add: [qoderIntlOAuth, qoderCnOAuth],
    import: credentialImport,
    present: presentAccount,
    refresh: refreshAccount,
    remove: removeAccount,
  }],
});
