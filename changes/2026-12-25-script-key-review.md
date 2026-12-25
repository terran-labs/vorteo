### Maintenance

- A prepared web build still refuses outputs made with an older build script, and an install script that runs another package's script counts every script as a dependency input.

## Maintenance review

Scope: four findings of an independent read of the dependency comparison. The prepared web build asks for the key with every script; `predependencies`, `postdependencies` and `node --run` are recognized; the rule about scripts that run others looks at all packages together. No change to installs, the wire or stored data. README overview is unaffected.
