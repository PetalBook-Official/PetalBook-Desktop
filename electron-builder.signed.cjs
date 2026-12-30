// electron-builder.json with the certificates of the environment (scripts/signing.ts).
const config = structuredClone(require('./electron-builder.json'))

// The certificate of CSC_LINK, and Apple's look through the app with APPLE_API_KEY.
delete config.mac.identity
delete config.mac.sign
Object.assign(config.mac, { hardenedRuntime: true, notarize: true })

const { WINDOWS_SIGN_ENDPOINT: endpoint, WINDOWS_SIGN_ACCOUNT: codeSigningAccountName, WINDOWS_SIGN_PROFILE: certificateProfileName, WINDOWS_SIGN_PUBLISHER: publisherName } = process.env
if (endpoint) config.win.azureSignOptions = { endpoint, codeSigningAccountName, certificateProfileName, publisherName }

// Without a certificate the build stops instead of going on unsigned.
module.exports = { ...config, forceCodeSigning: true }
