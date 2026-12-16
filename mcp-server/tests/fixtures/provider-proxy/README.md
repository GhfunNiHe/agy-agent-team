# Provider proxy test certificates

These certificates and the public test private key are synthetic fixtures. They
must never be imported into a system trust store or used outside these tests.
The test worker temporarily trusts the dedicated CA; server certificates are still
verified against the requested DNS name or IP. The CA's key is not distributed.

The ECDSA server certificate is signed by the dedicated test CA and is valid for
`provider.fixture.test` and `127.0.0.1` from 2020 to 2099. The reserved `.test`
hostname is provided only to the injected resolver and local CONNECT fixture;
every real socket in these tests stays on `127.0.0.1`.
