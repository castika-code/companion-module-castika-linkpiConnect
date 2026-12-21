// What Companion actually imports.
//
// Companion reads the class and the upgrade scripts off the imported module, and
// the module it imports is the ES bundle the build produces. A bundle built from
// a CommonJS entry carries a default export and nothing else, so named exports
// would not survive. This file is ES; everything behind it stays CommonJS.
import LinkpiConnectInstance from './main.js'

export default LinkpiConnectInstance
export const UpgradeScripts = LinkpiConnectInstance.UpgradeScripts
