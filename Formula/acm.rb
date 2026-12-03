# Homebrew formula for the standalone `acm` binary. The repository is its own
# tap. Homebrew 6 and later load no third-party tap they have not been told to
# trust, hence the first line:
#   brew trust --tap lucharo/acm
#   brew tap lucharo/acm https://github.com/lucharo/acm.git
#   brew install lucharo/acm/acm
# The formula installs only the binary; the acm-review skill comes from
# install.sh or `npx skills add lucharo/acm`. The release workflow rewrites the
# release tag and each sha256 below on every release
# (scripts/update-formula.ts), so do not edit them by hand.
class Acm < Formula
  desc "Local editor for human and AI review of a CriticMarkup Markdown file"
  homepage "https://acm.luischav.es"
  license "MIT"

  livecheck do
    url :stable
    strategy :github_latest
  end

  on_macos do
    on_arm do
      url "https://github.com/lucharo/acm/releases/download/v0.2.1/acm-darwin-arm64"
      sha256 "f1a25598c445c48d20da7421ad1e406352e64c0105e03d67d98b4b094db9578d"
    end
    on_intel do
      url "https://github.com/lucharo/acm/releases/download/v0.2.1/acm-darwin-x64"
      sha256 "ad8e6d8d4caf72c6c37bad8563a7e297e75678d7f36ec0d7e053016371e11f8b"
    end
  end

  # Releases ship no Linux arm64 binary. Homebrew validates every OS and arch
  # when it taps a trusted tap, so arm64 Linux still needs a url, or tapping
  # fails ("Invalid formula (arm64_linux)") on every Mac too. It gets the x64
  # asset, and the arch dependency stops an install there. `brew audit` allows
  # url only inside on_intel or on_arm, hence the two blocks.
  on_linux do
    depends_on arch: :x86_64
    on_intel do
      url "https://github.com/lucharo/acm/releases/download/v0.2.1/acm-linux-x64"
      sha256 "ba1cd8f306be5d738b058cec635ef25efe00b54a5e06f0b36c0c3883606bbbf8"
    end
    on_arm do
      url "https://github.com/lucharo/acm/releases/download/v0.2.1/acm-linux-x64"
      sha256 "ba1cd8f306be5d738b058cec635ef25efe00b54a5e06f0b36c0c3883606bbbf8"
    end
  end

  def install
    bin.install Dir["acm-*"].first => "acm"
  end

  test do
    assert_match "acm", shell_output("#{bin}/acm --help")
  end
end
