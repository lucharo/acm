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
      url "https://github.com/lucharo/acm/releases/download/v0.3.6/acm-darwin-arm64"
      sha256 "bd35d101395e2bba929cd838402bf86b87285d706e77989d35ff86e59970b976"
    end
    on_intel do
      url "https://github.com/lucharo/acm/releases/download/v0.3.6/acm-darwin-x64"
      sha256 "23473b8d5dd6a419650892818d054925b28d046e53bdcec6b4024be1237176ba"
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
      url "https://github.com/lucharo/acm/releases/download/v0.3.6/acm-linux-x64"
      sha256 "8bc7ba32818901b4a2f4855717515339ffbde4c771e9b0933e1780dd1e5c3a22"
    end
    on_arm do
      url "https://github.com/lucharo/acm/releases/download/v0.3.6/acm-linux-x64"
      sha256 "8bc7ba32818901b4a2f4855717515339ffbde4c771e9b0933e1780dd1e5c3a22"
    end
  end

  def install
    bin.install Dir["acm-*"].first => "acm"
  end

  test do
    assert_match "acm", shell_output("#{bin}/acm --help")
  end
end
