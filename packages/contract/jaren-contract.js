#!/usr/bin/env node
// The jaren-contract command. It sits at the package root because npm marks a root
// bin executable when it packs, whatever mode the checkout gave it, so the
// archive is the same on every platform; the command itself is src/cli.js.
import './src/cli.js';
