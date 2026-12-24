### Improvements

- The Host no longer carries the launch test that was removed from Settings. Refused worker launches are still written to the Host's log.

## Maintenance review

Removes `agent.launch.check.request` and its response, the session handler, `create-agent/launch-check.ts`, `checkCreateAgent`, `paseoToolCatalogForThread` and `DaemonClient.checkAgentLaunch`, by reversing the Host side of the commit that added them, so the create path has its earlier shape again. The daemon stops advertising `features.launchCheck`; the optional field stays in the `server_info` schema until 2027-06-24. The refused-launch log, including input the create_agent check refuses, is unchanged. Tests of the removed check are deleted. The "Launch self-test" inventory entry is removed and the protocol compatibility paragraph records the retirement. The interface part must be merged first, because it is the only caller. README is unchanged.
