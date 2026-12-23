// Signs the macOS app ad hoc, whatever certificates this computer has.
// electron-builder looks for "-" as a part of a certificate's name, and takes
// a personal one that has a hyphen in it.
const { signAsync } = require('@electron/osx-sign')

module.exports = (options) => signAsync({ ...options, identity: '-', identityValidation: false })
