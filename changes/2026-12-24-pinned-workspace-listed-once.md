### Fixes

- A pinned workspace no longer appears twice in Pinned, and Unpin takes it out in one press.

## Maintenance review

Applies to every theme. Setting the folders up gives each workspace a folder of its own and copies the workspace's pin onto it, so Pinned listed the workspace and that folder, and unpinning one left the other. The workspace's row now speaks for both. Every way to unpin a workspace clears the folder's pin too, once the Host has taken the workspace's, and so does Unpin in that folder's menu. A Host that refuses keeps both pins. While the folders are being set up, unpinning a workspace says that folder changes are paused and changes nothing. In a docked theme the workspace's pinned threads stand under it unless their own label files them in another folder. Two pins stay stored for older clients. No protocol, daemon or stored-data change. The case with the workspace's own folder joins the existing test of the places, and a browser test presses Unpin during a set-up, on a Host that refuses, and on one that accepts. The Pinned threads entry of the inventory describes it. README unaffected: it does not describe pins.
