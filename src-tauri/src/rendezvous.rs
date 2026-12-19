//! Turning a 6-digit code into "where is the host".
//!
//! The code deterministically derives an ed25519 key. The host signs a small DNS
//! packet with it ("_hearth TXT id=<iroh endpoint id>") and publishes it to the
//! Mainline DHT (the BitTorrent DHT, millions of nodes, nobody owns it) and to the
//! public pkarr relays as a fast path. The partner derives the same key from the code
//! and looks it up. No server of ours is involved.
//!
//! Anyone who knows the code can find the host's endpoint id, which is why the host
//! still approves every join request.

use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use iroh::EndpointId;
use pkarr::{dns::rdata::RData, Client, Keypair, ResolvePolicy, SignedPacket};

const RECORD: &str = "_hearth";

fn keypair(code: &str) -> Keypair {
    let secret = blake3::derive_key("hearth 2026-12 session code v1", code.as_bytes());
    Keypair::from_secret_key(&secret)
}

pub fn new_client() -> Result<Client> {
    Ok(Client::builder().build()?)
}

pub fn new_code() -> String {
    format!("{:06}", rand::random_range(0..1_000_000u32))
}

pub fn is_valid_code(code: &str) -> bool {
    code.len() == 6 && code.chars().all(|c| c.is_ascii_digit())
}

pub async fn publish(client: &Client, code: &str, id: EndpointId) -> Result<()> {
    let kp = keypair(code);
    let value = format!("id={id}");
    let packet = SignedPacket::builder()
        .txt(RECORD.try_into()?, value.as_str().try_into()?, 300)
        .sign(&kp)?;
    client
        .publish(&packet)
        .await
        .context("couldn't announce the room (are you online?)")?;
    Ok(())
}

/// Find the endpoint id for a code. Retries for a while because a freshly
/// published record can take a few seconds to spread.
pub async fn resolve(client: &Client, code: &str, timeout: Duration) -> Result<EndpointId> {
    let key = keypair(code).public_key();
    let started = Instant::now();
    loop {
        if let Ok(packet) = client.resolve(&key, ResolvePolicy::NetworkOnly).await {
            for rr in packet.resource_records(RECORD) {
                if let RData::TXT(txt) = &rr.rdata {
                    let s: String = txt.clone().try_into().unwrap_or_default();
                    if let Some(id) = s.strip_prefix("id=") {
                        return id.parse().context("bad record for this code");
                    }
                }
            }
        }
        if started.elapsed() > timeout {
            bail!("No room found for this code. Check the code and that the host is still hosting.");
        }
        tokio::time::sleep(Duration::from_millis(800)).await;
    }
}
