//! Room invites: the text a host copies and sends to whoever they're watching with.
//!
//! An invite is `hearth-` followed by base32 of: a version byte, the host's endpoint
//! id (32 bytes, its public key) and a random 16-byte room secret. The guest connects
//! straight to that endpoint id; QUIC's handshake proves it's really the host's
//! computer, so nobody can stand in for the host. The host only lets in a stranger
//! who shows the current room's secret, and a new secret is made for every room, so
//! an old invite stops working once that room ends.

use anyhow::{bail, Context, Result};
use data_encoding::BASE32_NOPAD;
use iroh::EndpointId;

const PREFIX: &str = "hearth-";
const VERSION: u8 = 1;
const LEN: usize = 1 + 32 + 16;

pub type Secret = [u8; 16];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invite {
    pub host: EndpointId,
    pub secret: Secret,
}

pub fn new_secret() -> Secret {
    rand::random()
}

pub fn encode(host: EndpointId, secret: &Secret) -> String {
    let mut bytes = Vec::with_capacity(LEN);
    bytes.push(VERSION);
    bytes.extend_from_slice(host.as_bytes());
    bytes.extend_from_slice(secret);
    format!("{PREFIX}{}", BASE32_NOPAD.encode(&bytes).to_ascii_lowercase())
}

/// Reads an invite out of whatever was pasted: a bare invite, one with spaces or line
/// breaks a chat app added, or a whole message with the invite somewhere inside.
pub fn parse(text: &str) -> Result<Invite> {
    let lower = text.to_ascii_lowercase();
    let start = lower.find(PREFIX).map(|i| i + PREFIX.len()).unwrap_or(0);
    let body: String = lower[start..]
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .take_while(|c| c.is_ascii_alphanumeric())
        .collect::<String>()
        .to_ascii_uppercase();
    if body.is_empty() {
        bail!("Paste the invite the host sent you. It starts with \"hearth-\".");
    }
    let bytes = BASE32_NOPAD
        .decode(body.as_bytes())
        .ok()
        .filter(|b| b.len() == LEN)
        .context("That invite looks incomplete. Copy the whole thing and try again.")?;
    if bytes[0] != VERSION {
        bail!("This invite is from a different version of Hearth. Update both apps.");
    }
    let id: [u8; 32] = bytes[1..33].try_into().unwrap();
    let host = EndpointId::from_bytes(&id).ok().context("That invite isn't valid. Ask the host to copy it again.")?;
    let secret: Secret = bytes[33..].try_into().unwrap();
    Ok(Invite { host, secret })
}

/// Compares secrets without leaking how many leading bytes matched.
pub fn same_secret(a: &Secret, b: &Secret) -> bool {
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> (EndpointId, Secret) {
        (iroh::SecretKey::generate().public(), new_secret())
    }

    #[test]
    fn round_trip() {
        let (id, s) = sample();
        let text = encode(id, &s);
        assert!(text.starts_with("hearth-"));
        assert_eq!(parse(&text).unwrap(), Invite { host: id, secret: s });
    }

    #[test]
    fn survives_what_chat_apps_do() {
        let (id, s) = sample();
        let text = encode(id, &s);
        let want = Invite { host: id, secret: s };
        // Upper-cased, wrapped over lines, quoted inside a message, trailing punctuation.
        assert_eq!(parse(&text.to_uppercase()).unwrap(), want);
        let wrapped = format!("{}\n{}", &text[..40], &text[40..]);
        assert_eq!(parse(&wrapped).unwrap(), want);
        assert_eq!(parse(&format!("Join me on Hearth: {text}. See you!")).unwrap(), want);
        assert_eq!(parse(&format!("  {text}  ")).unwrap(), want);
    }

    #[test]
    fn rejects_bad_input() {
        let (id, s) = sample();
        let text = encode(id, &s);
        assert!(parse("").is_err());
        assert!(parse("123456").is_err());
        assert!(parse(&text[..text.len() - 5]).is_err());
        assert!(parse(&format!("{text}aa")).is_err());
        let mut v = text.clone().into_bytes();
        v[8] = if v[8] == b'a' { b'b' } else { b'a' }; // version byte changed
        assert!(parse(std::str::from_utf8(&v).unwrap()).is_err());
    }

    #[test]
    fn secrets_differ_per_room() {
        assert_ne!(new_secret(), new_secret());
        let (_, s) = sample();
        assert!(same_secret(&s, &s));
        let mut t = s;
        t[15] ^= 1;
        assert!(!same_secret(&s, &t));
    }
}
