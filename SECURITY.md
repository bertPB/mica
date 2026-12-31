# Security

Please report a security problem privately, not in an issue:
[report a vulnerability](https://github.com/bertPB/mica/security/advisories/new).

Only the latest version gets fixes. mica is maintained by one person, so an answer can take a few
days.

A paired device has full access to the server it is paired with, and agents act without asking
unless you turn approvals on. That is how mica is meant to work, and
[the trust model](docs/docker.md#trust-model) explains it. A way in without pairing, or a way around
an approval or a PC's permission, is a security problem.
