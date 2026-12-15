//! Live probe for the Antigravity local quota channel.
//!
//! Run from the repository root:
//!   cargo run --manifest-path rust-core/Cargo.toml --features providers --example antigravity_probe
//!
//! Prints the normalized provider sample exactly as Quota Deck would display
//! it. Read-only: it never writes files and never refreshes the server quota.

#[cfg(feature = "providers")]
#[tokio::main(flavor = "current_thread")]
async fn main() {
    match quota_deck_core::providers::antigravity_sample().await {
        Some(value) => {
            println!(
                "{}",
                serde_json::to_string_pretty(&value).expect("JSON 序列化失败")
            );
        }
        None => {
            println!("未检测到 Antigravity 安装（~/.gemini/antigravity* 不存在），卡片将隐藏")
        }
    }
}

#[cfg(not(feature = "providers"))]
fn main() {
    eprintln!("请用 --features providers 构建此示例");
}